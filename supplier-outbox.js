"use strict";

const DEFAULT_MAX_ATTEMPTS = 5;
const MAX_ERROR_LENGTH = 1000;

function positiveInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(name + " must be a positive safe integer");
  }
  return value;
}

function requiredText(value, name, maxLength = 128) {
  if (typeof value !== "string" || !value.trim() || value.length > maxLength) {
    throw new TypeError(name + " is invalid");
  }
  return value.trim();
}

function safeError(value) {
  return String(value || "Unknown supplier outbox error").slice(0, MAX_ERROR_LENGTH);
}

function stableJson(value) {
  if (Array.isArray(value)) return "[" + value.map(stableJson).join(",") + "]";
  if (value && typeof value === "object") {
    return "{" + Object.keys(value).sort().map(key =>
      JSON.stringify(key) + ":" + stableJson(value[key])
    ).join(",") + "}";
  }
  return JSON.stringify(value);
}

async function runSupplierOutboxMigration(pool) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`
      CREATE TABLE IF NOT EXISTS supplier_order_outbox (
        id BIGSERIAL PRIMARY KEY,
        order_id INTEGER NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
        event_type TEXT NOT NULL DEFAULT 'supplier.order.submit'
          CHECK(event_type = 'supplier.order.submit'),
        payload JSONB NOT NULL,
        idempotency_key TEXT NOT NULL UNIQUE,
        supplier_order_id TEXT,
        status TEXT NOT NULL DEFAULT 'Pending'
          CHECK(status IN ('Pending','Processing','Completed','Failed','Unknown')),
        attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
        max_attempts INTEGER NOT NULL DEFAULT ${DEFAULT_MAX_ATTEMPTS}
          CHECK(max_attempts BETWEEN 1 AND 20),
        available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        lease_owner TEXT,
        lease_expires_at TIMESTAMPTZ,
        last_error TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        completed_at TIMESTAMPTZ,
        CHECK (
          (status = 'Processing' AND lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL)
          OR
          (status <> 'Processing' AND lease_owner IS NULL AND lease_expires_at IS NULL)
        )
      )
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS supplier_order_outbox_pending_idx
      ON supplier_order_outbox(available_at, id)
      WHERE status = 'Pending'
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS supplier_order_outbox_order_idx
      ON supplier_order_outbox(order_id, id DESC)
    `);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Enqueue in the SAME transaction as the wallet debit, order insert and
 * purchase ledger entry. This function never calls a supplier API.
 */
function normalizeSupplierCandidates(suppliers) {
  if (!Array.isArray(suppliers) || suppliers.length < 1 || suppliers.length > 20) {
    throw new TypeError("suppliers must contain between 1 and 20 eligible providers");
  }
  const seen = new Set();
  return suppliers.map((item) => {
    if (!item || typeof item !== "object") throw new TypeError("supplier candidate is invalid");
    const providerId = positiveInteger(Number(item.provider_id), "provider_id");
    if (seen.has(providerId)) throw new TypeError("supplier provider_id must be unique");
    seen.add(providerId);
    const providerCode = requiredText(item.provider_code, "provider_code", 32);
    const supplierGameCode = requiredText(item.supplier_game_code, "supplier_game_code", 200);
    const supplierPackageCode = requiredText(item.supplier_package_code, "supplier_package_code", 200);
    const catalogGameId = positiveInteger(Number(item.supplier_catalog_game_id), "supplier_catalog_game_id");
    const catalogPackageId = positiveInteger(Number(item.supplier_catalog_package_id), "supplier_catalog_package_id");
    const cost = requiredText(String(item.cost ?? ""), "cost", 32);
    if (!/^[0-9]+([.][0-9]{1,8})?$/.test(cost)) throw new TypeError("supplier cost must be a decimal USD amount");
    const currency = requiredText(item.currency, "currency", 3).toUpperCase();
    if (currency !== "USD") throw new TypeError("supplier currency must be USD");
    return {
      providerId,
      providerCode,
      supplierGameCode,
      supplierPackageCode,
      catalogGameId,
      catalogPackageId,
      cost,
      currency
    };
  });
}

async function enqueueSupplierOrder(client, {
  orderId,
  suppliers,
  maxAttempts = DEFAULT_MAX_ATTEMPTS
}) {
  positiveInteger(orderId, "orderId");
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 20) {
    throw new TypeError("maxAttempts must be an integer between 1 and 20");
  }
  const candidates = normalizeSupplierCandidates(suppliers);
  const idempotencyKey = "mmgs-order-" + orderId;
  const payload = JSON.stringify({ orderId, suppliers: candidates });
  const inserted = await client.query(`
    INSERT INTO supplier_order_outbox
      (order_id, event_type, payload, idempotency_key, max_attempts)
    VALUES ($1, 'supplier.order.submit', $2::jsonb, $3, $4)
    ON CONFLICT (order_id) DO NOTHING
    RETURNING *
  `, [orderId, payload, idempotencyKey, maxAttempts]);
  if (inserted.rowCount) return inserted.rows[0];

  const existing = await client.query(
    "SELECT * FROM supplier_order_outbox WHERE order_id=$1",
    [orderId]
  );
  if (!existing.rowCount || existing.rows[0].idempotency_key !== idempotencyKey) {
    throw new Error("SUPPLIER_OUTBOX_IDEMPOTENCY_CONFLICT");
  }
  let existingPayload = existing.rows[0].payload;
  if (typeof existingPayload === "string") {
    try {
      existingPayload = JSON.parse(existingPayload);
    } catch {
      throw new Error("SUPPLIER_OUTBOX_PAYLOAD_CONFLICT");
    }
  }
  if (stableJson(existingPayload) !== stableJson(JSON.parse(payload))) {
    throw new Error("SUPPLIER_OUTBOX_PAYLOAD_CONFLICT");
  }
  return existing.rows[0];
}

/**
 * A worker crash while a supplier request may have been in flight is
 * ambiguous. Expired leases are therefore moved to Unknown, never blindly
 * retried. Reconciliation must establish whether the supplier created it.
 */
async function claimNextSupplierJob(pool, { workerId, leaseSeconds = 60 }) {
  const owner = requiredText(workerId, "workerId", 128);
  if (!Number.isSafeInteger(leaseSeconds) || leaseSeconds < 10 || leaseSeconds > 900) {
    throw new TypeError("leaseSeconds must be between 10 and 900");
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`
      UPDATE supplier_orders so
      SET status='Unknown',
          last_error=COALESCE(so.last_error, 'Worker lease expired; supplier outcome requires reconciliation'),
          updated_at=NOW()
      FROM supplier_order_outbox outbox
      WHERE outbox.order_id=so.order_id
        AND outbox.status='Processing'
        AND outbox.lease_expires_at <= NOW()
        AND so.status='Pending'
    `);
    await client.query(`
      UPDATE supplier_order_outbox
      SET status='Unknown',
          lease_owner=NULL,
          lease_expires_at=NULL,
          last_error=COALESCE(last_error, 'Worker lease expired; supplier outcome requires reconciliation'),
          updated_at=NOW()
      WHERE status='Processing' AND lease_expires_at <= NOW()
    `);
    const candidate = await client.query(`
      SELECT id
      FROM supplier_order_outbox
      WHERE status='Pending' AND available_at <= NOW()
      ORDER BY available_at ASC, id ASC
      FOR UPDATE SKIP LOCKED
      LIMIT 1
    `);
    if (!candidate.rowCount) {
      await client.query("COMMIT");
      return null;
    }
    const claimed = await client.query(`
      UPDATE supplier_order_outbox
      SET status='Processing',
          attempts=attempts+1,
          lease_owner=$2,
          lease_expires_at=NOW() + ($3::int * INTERVAL '1 second'),
          updated_at=NOW()
      WHERE id=$1 AND status='Pending'
      RETURNING *
    `, [candidate.rows[0].id, owner, leaseSeconds]);
    await client.query("COMMIT");
    return claimed.rows[0] || null;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function markSupplierJobCompleted(pool, { jobId, workerId, supplierOrderId }) {
  positiveInteger(jobId, "jobId");
  const owner = requiredText(workerId, "workerId", 128);
  const supplierId = requiredText(supplierOrderId, "supplierOrderId", 200);
  const result = await pool.query(`
    UPDATE supplier_order_outbox
    SET status='Completed',
        supplier_order_id=$3,
        lease_owner=NULL,
        lease_expires_at=NULL,
        last_error=NULL,
        completed_at=NOW(),
        updated_at=NOW()
    WHERE id=$1 AND status='Processing' AND lease_owner=$2
    RETURNING id, order_id, status, supplier_order_id
  `, [jobId, owner, supplierId]);
  if (!result.rowCount) throw new Error("SUPPLIER_OUTBOX_LEASE_LOST");
  return result.rows[0];
}

/**
 * Only call after an authoritative supplier response proves no order was
 * created. Network timeouts and ambiguous 5xx outcomes must become Unknown.
 */
async function retrySupplierJob(pool, {
  jobId,
  workerId,
  error,
  delaySeconds = 30,
  forceRetry = false
}) {
  positiveInteger(jobId, "jobId");
  const owner = requiredText(workerId, "workerId", 128);
  if (!Number.isSafeInteger(delaySeconds) || delaySeconds < 1 || delaySeconds > 3600) {
    throw new TypeError("delaySeconds must be between 1 and 3600");
  }
  if (typeof forceRetry !== "boolean") throw new TypeError("forceRetry must be a boolean");
  const result = await pool.query(`
    UPDATE supplier_order_outbox
    SET status=CASE WHEN attempts >= max_attempts AND $5 = FALSE THEN 'Failed' ELSE 'Pending' END,
        available_at=NOW() + ($3::int * INTERVAL '1 second'),
        lease_owner=NULL,
        lease_expires_at=NULL,
        last_error=$4,
        updated_at=NOW()
    WHERE id=$1 AND status='Processing' AND lease_owner=$2
    RETURNING id, order_id, status, attempts, max_attempts
  `, [jobId, owner, delaySeconds, safeError(error), forceRetry]);
  if (!result.rowCount) throw new Error("SUPPLIER_OUTBOX_LEASE_LOST");
  return result.rows[0];
}

async function markSupplierJobUnknown(pool, { jobId, workerId, error }) {
  positiveInteger(jobId, "jobId");
  const owner = requiredText(workerId, "workerId", 128);
  const result = await pool.query(`
    UPDATE supplier_order_outbox
    SET status='Unknown',
        lease_owner=NULL,
        lease_expires_at=NULL,
        last_error=$3,
        updated_at=NOW()
    WHERE id=$1 AND status='Processing' AND lease_owner=$2
    RETURNING id, order_id, status
  `, [jobId, owner, safeError(error)]);
  if (!result.rowCount) throw new Error("SUPPLIER_OUTBOX_LEASE_LOST");
  return result.rows[0];
}

module.exports = {
  DEFAULT_MAX_ATTEMPTS,
  runSupplierOutboxMigration,
  enqueueSupplierOrder,
  claimNextSupplierJob,
  markSupplierJobCompleted,
  retrySupplierJob,
  markSupplierJobUnknown
};
