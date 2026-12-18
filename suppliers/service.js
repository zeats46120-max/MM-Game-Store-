"use strict";

const { SupplierError, SupplierTimeoutError, sanitizeErrorMessage } = require("./http-client");

const ALLOWED_NON_LIVE_SUPPLIER_MODES = new Set(["mock", "sandbox"]);

function getAdapterMode(adapter) {
  if (!adapter) return "";
  if (typeof adapter.getMode === "function") {
    return String(adapter.getMode() || "").trim().toLowerCase();
  }
  if (typeof adapter.getRuntimeInfo === "function") {
    return String(adapter.getRuntimeInfo()?.mode || "").trim().toLowerCase();
  }
  return "";
}

function assertSupplierOrderSubmissionAllowed(adapter) {
  const mode = getAdapterMode(adapter);
  if (ALLOWED_NON_LIVE_SUPPLIER_MODES.has(mode)) return mode;
  const runtime = typeof adapter?.getRuntimeInfo === "function" ? adapter.getRuntimeInfo() : null;
  if (mode === "live" && runtime?.liveOrdersEnabled === true) return mode;
  const err = new SupplierError(
    "Supplier order submission is disabled unless Mock/Sandbox mode is active or Live orders are explicitly enabled.",
    { code: "LIVE_ORDERS_DISABLED", status: 409, retryable: false }
  );
  err.statusCode = 409;
  throw err;
}

function assertMockOrSandboxSupplierMode(adapter, operation = "supplier operation") {
  const mode = getAdapterMode(adapter);
  if (!ALLOWED_NON_LIVE_SUPPLIER_MODES.has(mode)) {
    const err = new SupplierError(
      `Live supplier operations are disabled for ${operation}; only Mock or Sandbox mode is allowed.`,
      {
        code: "LIVE_SUPPLIER_OPERATIONS_DISABLED",
        status: 409,
        retryable: false
      }
    );
    err.statusCode = 409;
    throw err;
  }
  return mode;
}

async function ensureSupplierWebhookSchema(pool) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(74125, 5)");
    await client.query(`
      CREATE TABLE IF NOT EXISTS supplier_webhook_events (
        id BIGSERIAL PRIMARY KEY,
        provider_code TEXT NOT NULL,
        event_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        supplier_order_id TEXT,
        idempotency_key TEXT,
        status TEXT NOT NULL,
        received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE(provider_code, event_id)
      )
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS supplier_webhook_events_lookup_idx
      ON supplier_webhook_events(provider_code, supplier_order_id, received_at DESC)
    `);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

function buildOrderAttemptIdempotencyKey(orderId, attemptNumber, providerCode) {
  return `MMGS-ORD-${orderId}-ATT-${attemptNumber}-${String(providerCode || "").toUpperCase()}`;
}

/**
 * Syncs a supplier's product catalog into supplier_catalog_games and
 * supplier_catalog_packages, records supplier_price_history on cost changes,
 * and triggers existing store auto-repricing (Supplier USD * 1.035 * 6000 MMK
 * rounded to nearest 10 MMK) for mapped packages.
 */
async function syncSupplierCatalog({
  pool,
  adapter,
  providerId,
  lockSupplierPricePackages,
  captureSupplierPriceCosts,
  applySupplierPriceTransitions
}) {
  assertMockOrSandboxSupplierMode(adapter, "catalog sync");
  const catalog = await adapter.fetchCatalog();
  const items = Array.isArray(catalog.items) ? catalog.items : [];

  const client = await pool.connect();
  let inTransaction = false;
  let gamesUpserted = 0;
  let packagesUpserted = 0;
  let priceChangesRecorded = 0;

  try {
    await client.query("BEGIN");
    inTransaction = true;
    await client.query("SELECT pg_advisory_xact_lock(74124,1)");

    const mapped = await client.query(`
      SELECT DISTINCT package_id
      FROM supplier_package_mappings
      WHERE provider_id=$1
      ORDER BY package_id
    `, [providerId]);
    const affectedPackageIds = lockSupplierPricePackages
      ? await lockSupplierPricePackages(client, mapped.rows.map(r => r.package_id))
      : [];
    const oldSupplierCosts = captureSupplierPriceCosts
      ? await captureSupplierPriceCosts(client, affectedPackageIds)
      : new Map();

    const gameIdsByCode = new Map();

    for (const item of items) {
      if (!item.supplierGameCode || !item.supplierPackageCode) continue;

      let catalogGameId = gameIdsByCode.get(item.supplierGameCode);
      if (!catalogGameId) {
        const existingGame = await client.query(
          `SELECT id FROM supplier_catalog_games WHERE provider_id=$1 AND supplier_game_code=$2`,
          [providerId, item.supplierGameCode]
        );
        if (existingGame.rowCount) {
          catalogGameId = existingGame.rows[0].id;
          await client.query(
            `UPDATE supplier_catalog_games
             SET name=$3, active=$4, updated_at=NOW()
             WHERE id=$1 AND provider_id=$2`,
            [catalogGameId, providerId, item.supplierGameName, item.available !== false]
          );
        } else {
          const insertedGame = await client.query(
            `INSERT INTO supplier_catalog_games(provider_id, supplier_game_code, name, active)
             VALUES($1, $2, $3, $4)
             RETURNING id`,
            [providerId, item.supplierGameCode, item.supplierGameName, item.available !== false]
          );
          catalogGameId = insertedGame.rows[0].id;
        }
        gameIdsByCode.set(item.supplierGameCode, catalogGameId);
        gamesUpserted += 1;
      }

      const cost = Number.isFinite(Number(item.costUsd)) && Number(item.costUsd) >= 0
        ? Number(item.costUsd)
        : null;
      const currency = String(item.currency || "USD").toUpperCase();

      const existingPkg = await client.query(
        `SELECT id, name, cost, currency
         FROM supplier_catalog_packages
         WHERE provider_id=$1 AND supplier_package_code=$2
         FOR UPDATE`,
        [providerId, item.supplierPackageCode]
      );

      if (existingPkg.rowCount) {
        const prev = existingPkg.rows[0];
        const prevCost = prev.cost === null ? null : Number(prev.cost);
        const changed = prevCost !== cost || String(prev.currency).toUpperCase() !== currency;

        await client.query(
          `UPDATE supplier_catalog_packages
           SET supplier_game_id=$3, name=$4, cost=$5, currency=$6, active=$7, updated_at=NOW()
           WHERE id=$1 AND provider_id=$2`,
          [prev.id, providerId, catalogGameId, item.name, cost, currency, item.available !== false]
        );
        if (changed) {
          await client.query(
            `INSERT INTO supplier_price_history
               (provider_id, supplier_catalog_package_id, package_name, old_cost, new_cost, old_currency, new_currency)
             VALUES($1, $2, $3, $4, $5, $6, $7)`,
            [providerId, prev.id, prev.name, prevCost, cost, prev.currency, currency]
          );
          priceChangesRecorded += 1;
        }
      } else {
        await client.query(
          `INSERT INTO supplier_catalog_packages
             (provider_id, supplier_game_id, supplier_package_code, name, cost, currency, active)
           VALUES($1, $2, $3, $4, $5, $6, $7)`,
          [providerId, catalogGameId, item.supplierPackageCode, item.name, cost, currency, item.available !== false]
        );
      }
      packagesUpserted += 1;
    }

    if (applySupplierPriceTransitions && affectedPackageIds.length > 0) {
      await applySupplierPriceTransitions(client, affectedPackageIds, oldSupplierCosts);
    }

    await client.query("COMMIT");
    inTransaction = false;

    return {
      ok: true,
      mode: catalog.mode,
      gamesUpserted,
      packagesUpserted,
      priceChangesRecorded,
      affectedStorePackages: affectedPackageIds.length
    };
  } catch (err) {
    if (inTransaction) {
      await client.query("ROLLBACK").catch(() => {});
    }
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Creates a supplier_orders attempt row atomically, submits to the supplier adapter
 * with a deterministic Idempotency-Key, and transitions the attempt state safely.
 *
 * SAFETY GUARANTEES:
 * - Never touches customer wallets or wallet_transactions.
 * - On Timeout or ambiguous network error, transitions attempt to "Unknown" and
 *   NEVER marks the order as "Completed".
 */
async function submitOrderToSupplier({
  pool,
  registry,
  orderId,
  getNextSupplierForOrder,
  transitionSupplierAttempt
}) {
  const client = await pool.connect();
  let inTransaction = false;
  let attemptRow = null;
  let selectedSupplier = null;
  let orderSnapshot = null;

  try {
    await client.query("BEGIN");
    inTransaction = true;

    const orderRes = await client.query(
      `SELECT id, game_name, package_name, player_id, server_id, status
       FROM orders
       WHERE id=$1
       FOR UPDATE`,
      [orderId]
    );
    if (!orderRes.rowCount) {
      const e = new Error("Order မတွေ့ပါ။");
      e.statusCode = 404;
      throw e;
    }
    orderSnapshot = orderRes.rows[0];
    if (["Completed", "Rejected"].includes(orderSnapshot.status)) {
      const e = new Error("Terminal ဖြစ်ပြီးသား Order ကို Supplier ထံ မပို့နိုင်ပါ။");
      e.statusCode = 409;
      throw e;
    }

    const next = await getNextSupplierForOrder(client, orderId);
    if (!next.supplier) {
      const e = new Error(`Eligible supplier unavailable: ${next.reason}`);
      e.statusCode = 409;
      e.reason = next.reason;
      throw e;
    }
    selectedSupplier = next.supplier;

    const adapter = registry.getAdapter(selectedSupplier.provider_code);
    if (!adapter) {
      const e = new Error(`No adapter implemented for provider ${selectedSupplier.provider_code}`);
      e.statusCode = 422;
      throw e;
    }

    // Reject disabled Live orders before an attempt row is created.
    assertSupplierOrderSubmissionAllowed(adapter);

    const idempotencyKey = buildOrderAttemptIdempotencyKey(orderId, next.attempt_number, selectedSupplier.provider_code);
    const inserted = await client.query(
      `INSERT INTO supplier_orders
         (order_id, provider_id, idempotency_key, status, attempts, attempt_number)
       VALUES($1, $2, $3, 'Pending', 1, $4)
       RETURNING *`,
      [orderId, selectedSupplier.provider_id, idempotencyKey, next.attempt_number]
    );
    attemptRow = inserted.rows[0];

    await client.query("COMMIT");
    inTransaction = false;
  } catch (err) {
    if (inTransaction) {
      await client.query("ROLLBACK").catch(() => {});
    }
    throw err;
  } finally {
    client.release();
  }

  // External / mock adapter call executes OUTSIDE the database transaction so DB locks
  // are never held across network I/O or timeouts.
  const adapter = registry.getAdapter(selectedSupplier.provider_code);
  let nextStatus = "Unknown";
  let supplierOrderId = null;
  let lastError = null;
  let mode = adapter.getMode();

  try {
    const result = await adapter.submitOrder({
      idempotencyKey: attemptRow.idempotency_key,
      productCode: selectedSupplier.supplier_package_code,
      quantity: 1,
      playerId: orderSnapshot.player_id,
      serverId: orderSnapshot.server_id || null,
      maxUnitPriceUsd: selectedSupplier.cost || null
    });
    mode = result.mode || mode;
    supplierOrderId = result.supplierOrderId || null;
    if (result.status === "Completed") {
      // Pending -> Submitted -> Completed requires two-step valid transition if supplier
      // responds synchronously with Completed, or Pending -> Submitted/Processing first.
      nextStatus = "Completed";
    } else if (result.status === "Failed") {
      nextStatus = "Failed";
      lastError = sanitizeErrorMessage(result.errorMessage || result.errorCode || "Supplier rejected order");
    } else if (result.status === "Processing" || result.status === "Submitted") {
      nextStatus = "Submitted";
    } else {
      nextStatus = "Unknown";
      lastError = sanitizeErrorMessage(result.errorMessage || "Supplier returned ambiguous status");
    }
  } catch (err) {
    if (err instanceof SupplierTimeoutError || err?.outcome === "Unknown") {
      // CRITICAL: On timeout or ambiguous failure, ALWAYS mark as Unknown — NEVER Completed.
      nextStatus = "Unknown";
      lastError = sanitizeErrorMessage(err.message || "Supplier request timed out");
    } else if (err instanceof SupplierError) {
      nextStatus = err.outcome === "Unknown" ? "Unknown" : "Failed";
      lastError = sanitizeErrorMessage(err.message || err.code);
    } else {
      nextStatus = "Unknown";
      lastError = sanitizeErrorMessage(err?.message || "Unexpected supplier error");
    }
  }

  const updateClient = await pool.connect();
  let updateInTx = false;
  try {
    await updateClient.query("BEGIN");
    updateInTx = true;

    // Keep the same lock order as transitionSupplierAttempt (order, then attempt)
    // to avoid deadlocks with concurrent webhook/poll transactions.
    const lockedOrder = await updateClient.query(
      "SELECT status FROM orders WHERE id=$1 FOR UPDATE",
      [orderId]
    );
    if (!lockedOrder.rowCount) throw new Error("ORDER_NOT_FOUND");
    const currentRes = await updateClient.query(
      "SELECT status FROM supplier_orders WHERE id=$1 AND order_id=$2 FOR UPDATE",
      [attemptRow.id, orderId]
    );
    if (!currentRes.rowCount) throw new Error("SUPPLIER_ATTEMPT_NOT_FOUND");
    const currentStatus = currentRes.rows[0].status;
    const terminalStatuses = new Set(["Completed", "Failed", "Unknown"]);
    const statusRank = { Pending: 0, Submitted: 1, Processing: 2, Completed: 3, Failed: 3, Unknown: 3 };

    // A signed webhook may have advanced the attempt while the submit HTTP request
    // was still in flight. Never let the later submit response overwrite newer state.
    let finalTransition;
    if (terminalStatuses.has(currentStatus) || statusRank[nextStatus] <= statusRank[currentStatus]) {
      const currentAttempt = await updateClient.query(
        "SELECT * FROM supplier_orders WHERE id=$1 AND order_id=$2",
        [attemptRow.id, orderId]
      );
      const currentOrder = await updateClient.query("SELECT status FROM orders WHERE id=$1", [orderId]);
      finalTransition = {
        attempt: currentAttempt.rows[0],
        order_status: currentOrder.rows[0]?.status || null
      };
    } else if (nextStatus === "Completed" && currentStatus === "Pending") {
      await transitionSupplierAttempt(updateClient, {
        orderId,
        attemptId: attemptRow.id,
        nextStatus: "Submitted",
        supplierOrderId,
        lastError: null
      });
      finalTransition = await transitionSupplierAttempt(updateClient, {
        orderId,
        attemptId: attemptRow.id,
        nextStatus: "Completed",
        supplierOrderId,
        lastError: null
      });
    } else {
      finalTransition = await transitionSupplierAttempt(updateClient, {
        orderId,
        attemptId: attemptRow.id,
        nextStatus,
        supplierOrderId,
        lastError
      });
    }

    await updateClient.query("COMMIT");
    updateInTx = false;

    return {
      ok: true,
      mode,
      provider_code: selectedSupplier.provider_code,
      attempt: finalTransition.attempt,
      order_status: finalTransition.order_status,
      unchanged: terminalStatuses.has(currentStatus) || statusRank[nextStatus] <= statusRank[currentStatus]
    };
  } catch (err) {
    if (updateInTx) {
      await updateClient.query("ROLLBACK").catch(() => {});
    }
    throw err;
  } finally {
    updateClient.release();
  }
}

async function pollSupplierAttemptStatus({
  pool,
  registry,
  orderId,
  attemptId,
  transitionSupplierAttempt
}) {
  const rowRes = await pool.query(
    `SELECT so.*, sp.code AS provider_code
     FROM supplier_orders so
     JOIN supplier_providers sp ON sp.id=so.provider_id
     WHERE so.id=$1 AND so.order_id=$2`,
    [attemptId, orderId]
  );
  if (!rowRes.rowCount) {
    const e = new Error("Supplier Attempt မတွေ့ပါ။");
    e.statusCode = 404;
    throw e;
  }

  const attempt = rowRes.rows[0];
  if (["Completed", "Failed", "Unknown"].includes(attempt.status)) {
    // Unknown requires explicit reconciliation; do not make outbound poll calls.
    return { ok: true, unchanged: true, attempt, order_status: null };
  }
  if (!attempt.supplier_order_id) {
    const e = new Error("Supplier Order ID မရှိသေးပါ (Reconcile လုပ်ရန်လိုအပ်ပါသည်)။");
    e.statusCode = 409;
    throw e;
  }

  const adapter = registry.getAdapter(attempt.provider_code);
  if (!adapter) {
    const e = new Error(`No adapter implemented for provider ${attempt.provider_code}`);
    e.statusCode = 422;
    throw e;
  }

  // Status polling is an outbound supplier operation. Enforce the same
  // server-side Mock/Sandbox-only policy as balance, catalog, and player checks.
  // This must run before adapter.getOrderStatus() so direct API calls cannot
  // trigger a Live supplier request, including for attempts awaiting review.
  assertMockOrSandboxSupplierMode(adapter, "supplier status polling");

  let statusRes;
  try {
    statusRes = await adapter.getOrderStatus({ supplierOrderId: attempt.supplier_order_id });
  } catch (err) {
    // Timeout on polling must NEVER mark the order as Completed.
    if (err instanceof SupplierTimeoutError || err?.outcome === "Unknown") {
      return {
        ok: true,
        unchanged: true,
        timedOut: true,
        attempt,
        warning: sanitizeErrorMessage(err.message)
      };
    }
    throw err;
  }

  const mappedStatus = statusRes.status;
  if (!["Processing", "Completed", "Failed", "Unknown"].includes(mappedStatus) || mappedStatus === attempt.status) {
    return { ok: true, unchanged: true, mode: statusRes.mode, attempt };
  }
  if (attempt.status === "Unknown") {
    // Unknown attempts require explicit admin reconciliation or webhook review; do not auto-override via polling.
    return { ok: true, unchanged: true, mode: statusRes.mode, attempt, polledStatus: mappedStatus };
  }

  const client = await pool.connect();
  let inTx = false;
  try {
    await client.query("BEGIN");
    inTx = true;
    // Match transitionSupplierAttempt's lock order and re-read after the network call:
    // a webhook may have advanced or terminally resolved this attempt while polling.
    await client.query("SELECT id FROM orders WHERE id=$1 FOR UPDATE", [orderId]);
    const currentRes = await client.query(
      "SELECT * FROM supplier_orders WHERE id=$1 AND order_id=$2 FOR UPDATE",
      [attemptId, orderId]
    );
    if (!currentRes.rowCount) {
      const e = new Error("SUPPLIER_ATTEMPT_NOT_FOUND");
      e.statusCode = 404;
      throw e;
    }
    const currentAttempt = currentRes.rows[0];
    const rank = { Pending: 0, Submitted: 1, Processing: 2, Completed: 3, Failed: 3, Unknown: 3 };
    if (["Completed", "Failed", "Unknown"].includes(currentAttempt.status) ||
        rank[mappedStatus] <= rank[currentAttempt.status]) {
      const currentOrder = await client.query("SELECT status FROM orders WHERE id=$1", [orderId]);
      await client.query("COMMIT");
      inTx = false;
      return {
        ok: true,
        unchanged: true,
        mode: statusRes.mode,
        attempt: currentAttempt,
        order_status: currentOrder.rows[0]?.status || null
      };
    }
    const transitioned = await transitionSupplierAttempt(client, {
      orderId,
      attemptId,
      nextStatus: mappedStatus,
      supplierOrderId: statusRes.supplierOrderId || attempt.supplier_order_id,
      lastError: mappedStatus === "Failed" ? sanitizeErrorMessage(statusRes.errorMessage || statusRes.errorCode || "Supplier failed order") : null
    });
    await client.query("COMMIT");
    inTx = false;
    return {
      ok: true,
      unchanged: false,
      mode: statusRes.mode,
      attempt: transitioned.attempt,
      order_status: transitioned.order_status
    };
  } catch (err) {
    if (inTx) await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function processSupplierWebhook({
  pool,
  registry,
  providerCode,
  rawBody,
  headers,
  transitionSupplierAttempt
}) {
  const adapter = registry.getAdapter(providerCode);
  if (!adapter) {
    return { ok: false, statusCode: 404, error: "Unknown supplier provider" };
  }

  const parsed = adapter.verifyAndParseWebhook({ rawBody, headers });
  if (!parsed.ok) {
    return { ok: false, statusCode: parsed.statusCode || 401, error: parsed.reason };
  }

  const client = await pool.connect();
  let inTx = false;
  try {
    await client.query("BEGIN");
    inTx = true;

    const dedupe = await client.query(
      `INSERT INTO supplier_webhook_events
         (provider_code, event_id, event_type, supplier_order_id, idempotency_key, status)
       VALUES($1, $2, $3, $4, $5, $6)
       ON CONFLICT(provider_code, event_id) DO NOTHING
       RETURNING id`,
      [
        parsed.providerCode,
        parsed.eventId,
        parsed.eventType,
        parsed.supplierOrderId,
        parsed.reference,
        parsed.status || "ignored"
      ]
    );

    if (!dedupe.rowCount) {
      await client.query("COMMIT");
      inTx = false;
      return { ok: true, statusCode: 200, duplicate: true, eventId: parsed.eventId };
    }

    if (!parsed.status || (!parsed.supplierOrderId && !parsed.reference)) {
      await client.query("COMMIT");
      inTx = false;
      return { ok: true, statusCode: 200, duplicate: false, ignored: true, eventId: parsed.eventId };
    }

    const attemptRes = await client.query(
      `SELECT so.id, so.order_id, so.status, so.supplier_order_id
       FROM supplier_orders so
       JOIN supplier_providers sp ON sp.id=so.provider_id
       WHERE UPPER(sp.code)=$1
         AND (
           ($2::text IS NOT NULL AND so.supplier_order_id=$2)
           OR ($2::text IS NULL AND $3::text IS NOT NULL AND so.idempotency_key=$3)
         )
       ORDER BY so.id DESC
       LIMIT 1
       FOR UPDATE OF so`,
      [parsed.providerCode, parsed.supplierOrderId, parsed.reference]
    );

    if (!attemptRes.rowCount) {
      // Do not consume the event ID before its order attempt exists.
      // Returning 503 after rollback lets the supplier retry delivery later.
      await client.query("ROLLBACK");
      inTx = false;
      return { ok: false, statusCode: 503, error: "supplier_order_not_matched_retry" };
    }

    const attempt = attemptRes.rows[0];
    if (["Completed", "Failed", "Unknown"].includes(attempt.status)) {
      // Never mutate already terminal or Unknown (awaiting manual reconciliation) rows.
      await client.query("COMMIT");
      inTx = false;
      return { ok: true, statusCode: 200, duplicate: false, matched: true, unchanged: true, eventId: parsed.eventId };
    }

    // Webhooks can race the submit response or arrive out of order.
    // Promote Pending through Submitted before Processing/Completed, and
    // acknowledge a late Submitted event after Processing without regressing state.
    if (attempt.status === "Processing" && parsed.status === "Submitted") {
      await client.query("COMMIT");
      inTx = false;
      return {
        ok: true, statusCode: 200, duplicate: false, matched: true,
        unchanged: true, stale: true, eventId: parsed.eventId
      };
    }

    if (parsed.status !== attempt.status) {
      if (attempt.status === "Pending" && ["Processing", "Completed"].includes(parsed.status)) {
        await transitionSupplierAttempt(client, {
          orderId: attempt.order_id,
          attemptId: attempt.id,
          nextStatus: "Submitted",
          supplierOrderId: parsed.supplierOrderId || attempt.supplier_order_id
        });
      }
      await transitionSupplierAttempt(client, {
        orderId: attempt.order_id,
        attemptId: attempt.id,
        nextStatus: parsed.status,
        supplierOrderId: parsed.supplierOrderId || attempt.supplier_order_id,
        lastError: parsed.status === "Failed"
          ? `Webhook reported ${parsed.eventType}`
          : (parsed.status === "Unknown" ? `Webhook requires review (${parsed.eventType})` : null)
      });
    }

    await client.query("COMMIT");
    inTx = false;
    return {
      ok: true,
      statusCode: 200,
      duplicate: false,
      matched: true,
      orderId: attempt.order_id,
      attemptId: attempt.id,
      appliedStatus: parsed.status,
      eventId: parsed.eventId
    };
  } catch (err) {
    if (inTx) await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

module.exports = {
  assertMockOrSandboxSupplierMode,
  assertSupplierOrderSubmissionAllowed,
  ensureSupplierWebhookSchema,
  buildOrderAttemptIdempotencyKey,
  syncSupplierCatalog,
  submitOrderToSupplier,
  pollSupplierAttemptStatus,
  processSupplierWebhook
};
