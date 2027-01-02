"use strict";

const {
  claimNextSupplierJob,
  markSupplierJobCompleted,
  markSupplierJobUnknown,
  retrySupplierJob
} = require("./supplier-outbox");
const { finalizeFailedSupplierOrder } = require("./order-refunds");
const {normalizeUsdCeiling}=require("./suppliers/packetup-client");

function requiredText(value, name, maxLength = 200) {
  if (typeof value !== "string" || !value.trim() || value.length > maxLength) {
    throw new TypeError(name + " is invalid");
  }
  return value.trim();
}

function parsePayload(payload) {
  const value = typeof payload === "string" ? JSON.parse(payload) : payload;
  if (!value || !Number.isSafeInteger(Number(value.orderId)) || Number(value.orderId) < 1 || !Array.isArray(value.suppliers)) {
    throw new Error("SUPPLIER_OUTBOX_PAYLOAD_INVALID");
  }
  return { orderId: Number(value.orderId), suppliers: value.suppliers };
}

function normalizeCandidates(suppliers, clients) {
  // The outbox snapshot is already ordered by PostgreSQL NUMERIC cost and
  // provider ID. Preserve that exact order; converting money to Number can
  // collapse distinct NUMERIC values at high magnitudes.
  return suppliers.filter(item => item &&
    Number.isSafeInteger(Number(item.providerId)) && Number(item.providerId) > 0 &&
    typeof item.providerCode === "string" && item.providerCode.trim() &&
    typeof item.supplierPackageCode === "string" && item.supplierPackageCode.trim() &&
    clients[item.providerCode] &&
    typeof clients[item.providerCode].createOrder === "function");
}

function errorSummary(error) {
  const code = typeof error?.code === "string" ? error.code.slice(0, 100) : "SUPPLIER_SUBMISSION_FAILED";
  const status = Number.isSafeInteger(error?.status) ? error.status : null;
  return status === null ? code : code + " (HTTP " + status + ")";
}

async function withClient(pool, callback) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await callback(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function prepareAttempt(pool, job, candidates, workerId) {
  const payload = parsePayload(job.payload);
  return withClient(pool, async client => {
    const orderResult = await client.query(
      "SELECT id,player_id,server_id,status FROM orders WHERE id=$1 FOR UPDATE",
      [payload.orderId]
    );
    if (!orderResult.rowCount) throw new Error("SUPPLIER_OUTBOX_ORDER_NOT_FOUND");
    const order = orderResult.rows[0];
    if (["Completed", "Rejected"].includes(order.status)) {
      await client.query(`
        UPDATE supplier_order_outbox
        SET status='Failed', lease_owner=NULL, lease_expires_at=NULL,
            last_error='Order is already terminal; supplier submission cancelled',
            updated_at=NOW()
        WHERE id=$1 AND status='Processing' AND lease_owner=$2
      `, [job.id, workerId]);
      return { terminal: true };
    }

    const attempted = await client.query(
      "SELECT id,provider_id,status,last_error,idempotency_key FROM supplier_orders WHERE order_id=$1",
      [payload.orderId]
    );
    // A definitive HTTP 429 means no supplier order was created. Reuse the
    // same supplier attempt and idempotency key after Retry-After instead of
    // incorrectly treating that provider as permanently exhausted.
    const retryBudgetAvailable = Number(job.attempts) < Number(job.max_attempts);
    const expiredRateLimits = attempted.rows.filter(row =>
      row.status === "Pending" && typeof row.last_error === "string" &&
      row.last_error.endsWith("(HTTP 429)") && !retryBudgetAvailable
    );
    for (const row of expiredRateLimits) {
      await client.query(
        "UPDATE supplier_orders SET status='Failed',updated_at=NOW() WHERE id=$1 AND status='Pending'",
        [row.id]
      );
      row.status = "Failed";
    }
    const retryableRateLimits = attempted.rows.filter(row =>
      row.status === "Pending" && typeof row.last_error === "string" &&
      row.last_error.endsWith("(HTTP 429)") && retryBudgetAvailable
    );
    // A stale/requeued job must never choose another provider when an earlier
    // attempt may already have delivered. Only definitive failures and the
    // same known-not-created rate-limit attempt can pass this guard.
    const safeRateLimitIds = new Set(retryableRateLimits.map(row => Number(row.id)));
    if (attempted.rows.some(row => row.status !== "Failed" && !safeRateLimitIds.has(Number(row.id)))) {
      await markSupplierJobUnknown(client, {
        jobId: Number(job.id), workerId,
        error: "SUPPLIER_PRIOR_ATTEMPT_REQUIRES_RECONCILIATION"
      });
      return { requiresReview: true };
    }
    const retryableIds = new Set(retryableRateLimits.map(row => Number(row.provider_id)));
    const attemptedIds = new Set(attempted.rows
      .filter(row => !retryableIds.has(Number(row.provider_id)))
      .map(row => Number(row.provider_id)));
    const candidate = candidates.find(item =>
      !attemptedIds.has(Number(item.providerId)) ||
      retryableIds.has(Number(item.providerId))
    );
    if (!candidate) {
      await client.query(`
        UPDATE supplier_order_outbox
        SET status='Failed', lease_owner=NULL, lease_expires_at=NULL,
            last_error='No configured, unattempted supplier adapter remains',
            updated_at=NOW()
        WHERE id=$1 AND status='Processing' AND lease_owner=$2
      `, [job.id, workerId]);
      const finalization = await finalizeFailedSupplierOrder(client, payload.orderId);
      return { exhausted: true, finalization };
    }

    const retryRow = retryableRateLimits.find(row =>
      Number(row.provider_id) === Number(candidate.providerId)
    );
    let attemptId;
    let attemptKey;
    if (retryRow) {
      const resumed = await client.query(`
        UPDATE supplier_orders
        SET attempts=attempts+1,last_error=NULL,updated_at=NOW()
        WHERE id=$1 AND status='Pending'
        RETURNING id,idempotency_key
      `, [retryRow.id]);
      if (!resumed.rowCount) throw new Error("SUPPLIER_RETRY_ATTEMPT_STATE_CHANGED");
      attemptId = resumed.rows[0].id;
      attemptKey = resumed.rows[0].idempotency_key;
    } else {
      const attemptNumberResult = await client.query(
        "SELECT COALESCE(MAX(attempt_number),0)::int+1 AS next_attempt FROM supplier_orders WHERE order_id=$1",
        [payload.orderId]
      );
      const attemptNumber = Number(attemptNumberResult.rows[0].next_attempt);
      attemptKey = "mmgs-" + payload.orderId + "-" + Number(candidate.providerId);
      const inserted = await client.query(`
        INSERT INTO supplier_orders
          (order_id,provider_id,idempotency_key,status,attempts,attempt_number)
        VALUES($1,$2,$3,'Pending',0,$4)
        RETURNING id
      `, [payload.orderId, Number(candidate.providerId), attemptKey, attemptNumber]);
      attemptId = inserted.rows[0].id;
    }

    return {
      order,
      candidate,
      attemptId,
      attemptKey,
      orderId: payload.orderId
    };
  });
}

async function settleUnknown(pool, job, workerId, attemptId, error) {
  return withClient(pool, async client => {
    await client.query(`
      UPDATE supplier_orders
      SET status='Unknown', attempts=GREATEST(attempts,1), last_error=$2, updated_at=NOW()
      WHERE id=$1 AND status='Pending'
    `, [attemptId, errorSummary(error)]);
    return markSupplierJobUnknown(client, {
      jobId: Number(job.id),
      workerId,
      error: errorSummary(error)
    });
  });
}

async function settleDefinitiveFailure(pool, job, workerId, attemptId, error, retryDelaySeconds) {
  return withClient(pool, async client => {
    await client.query(`
      UPDATE supplier_orders
      SET status=CASE WHEN $3 THEN 'Pending' ELSE 'Failed' END,
          attempts=GREATEST(attempts,1), last_error=$2, updated_at=NOW()
      WHERE id=$1 AND status='Pending'
    `, [attemptId, errorSummary(error), Number(error?.status) === 429]);

    const payload = parsePayload(job.payload);
    const attempts = await client.query(
      "SELECT provider_id,status,last_error FROM supplier_orders WHERE order_id=$1",
      [Number(job.order_id)]
    );
    const attemptedProviders = new Map(attempts.rows.map(row => [
      Number(row.provider_id),
      row
    ]));
    const hasRemainingCandidate = payload.suppliers.some(candidate => {
      const previous = attemptedProviders.get(Number(candidate.providerId));
      if (!previous) return true;
      return previous.status === "Pending" &&
        typeof previous.last_error === "string" &&
        previous.last_error.endsWith("(HTTP 429)") &&
        Number(job.attempts) < Number(job.max_attempts);
    });

    const result = await retrySupplierJob(client, {
      jobId: Number(job.id),
      workerId,
      error: errorSummary(error),
      delaySeconds: retryDelaySeconds,
      forceRetry: hasRemainingCandidate
    });
    if (result.status === "Failed") {
      result.finalization = await finalizeFailedSupplierOrder(client, Number(job.order_id));
    }
    return result;
  });
}

async function settleSubmitted(pool, job, workerId, attemptId, supplierOrderId) {
  return withClient(pool, async client => {
    const attempt = await client.query(`
      UPDATE supplier_orders
      SET status='Submitted',
          attempts=GREATEST(attempts,1),
          supplier_order_id=$2,
          updated_at=NOW()
      WHERE id=$1 AND status='Pending'
      RETURNING id
    `, [attemptId, supplierOrderId]);
    if (!attempt.rowCount) throw new Error("SUPPLIER_ATTEMPT_STATE_CHANGED");

    const order = await client.query(`
      UPDATE orders SET status='Processing'
      WHERE id=$1 AND status IN ('Pending','Processing')
      RETURNING id
    `, [Number(job.order_id)]);
    if (!order.rowCount) throw new Error("ORDER_STATE_CHANGED_DURING_SUPPLIER_SUBMISSION");

    return markSupplierJobCompleted(client, {
      jobId: Number(job.id),
      workerId,
      supplierOrderId
    });
  });
}

function createSupplierOutboxWorker({
  pool,
  clients,
  workerId,
  leaseSeconds = 60,
  retryDelaySeconds = 15,
  claim = claimNextSupplierJob
} = {}) {
  if (!pool || typeof pool.connect !== "function") throw new TypeError("pool is required");
  if (!clients || typeof clients !== "object") throw new TypeError("clients are required");
  const owner = requiredText(workerId, "workerId", 128);
  if (!Number.isSafeInteger(retryDelaySeconds) || retryDelaySeconds < 1 || retryDelaySeconds > 3600) {
    throw new RangeError("retryDelaySeconds must be between 1 and 3600");
  }

  return Object.freeze({
    async runOnce() {
      const job = await claim(pool, { workerId: owner, leaseSeconds });
      if (!job) return { status: "idle" };

      let payload;
      try {
        payload = parsePayload(job.payload);
      } catch (error) {
        await markSupplierJobUnknown(pool, {
          jobId: Number(job.id),
          workerId: owner,
          error: "SUPPLIER_OUTBOX_PAYLOAD_INVALID"
        });
        return { status: "unknown", reason: "invalid_payload" };
      }

      const candidates = normalizeCandidates(payload.suppliers, clients);
      let prepared;
      try {
        prepared = await prepareAttempt(pool, job, candidates, owner);
      } catch (error) {
        await markSupplierJobUnknown(pool, {
          jobId: Number(job.id),
          workerId: owner,
          error: "SUPPLIER_ATTEMPT_PREPARATION_FAILED"
        });
        return { status: "unknown", reason: "attempt_preparation_failed" };
      }
      if (prepared.terminal) return { status: "cancelled" };
      if (prepared.requiresReview) return { status: "unknown", reason: "prior_attempt_requires_reconciliation", orderId: payload.orderId };
      if (prepared.exhausted) {
        const finalization = prepared.finalization || { status: "manual_review" };
        return {
          status: finalization.status === "manual_review" ? "unknown" : "failed",
          reason: "no_supplier_available",
          refundStatus: finalization.status
        };
      }

      const { candidate, order, attemptId, attemptKey, orderId } = prepared;
      const providerClient = clients[candidate.providerCode];
      let response;
      try {
        let cap={};
        if(candidate.providerCode==="PACKETUP"){
          try{cap={maxUnitPrice:normalizeUsdCeiling(candidate.cost)};}
          catch{throw Object.assign(new Error("Supplier price ceiling missing or invalid"),{code:"PACKETUP_PRICE_CAP_INVALID",outcomeUnknown:true});}
        }
        response = await providerClient.createOrder({
          sku: requiredText(candidate.supplierPackageCode, "supplierPackageCode"),
          quantity: 1,
          uid: typeof order.player_id === "string" && order.player_id !== "N/A" ? order.player_id : undefined,
          zone: typeof order.server_id === "string" ? order.server_id : undefined,
          idempotencyKey: attemptKey,
          ...cap
        });
      } catch (error) {
        const summary = errorSummary(error);
        const ambiguous = error?.outcomeUnknown !== false || Number(error?.status) === 409;
        if (ambiguous) {
          await settleUnknown(pool, job, owner, attemptId, error);
          return { status: "unknown", orderId, providerCode: candidate.providerCode, error: summary };
        }
        const retryDelay = Number.isSafeInteger(error?.retryAfterSeconds) &&
          error.retryAfterSeconds >= 1 && error.retryAfterSeconds <= 3600
          ? error.retryAfterSeconds
          : retryDelaySeconds;
        const result = await settleDefinitiveFailure(
          pool, job, owner, attemptId, error, retryDelay
        );
        return {
          status: result.status === "Failed"
            ? (result.finalization?.status === "manual_review" ? "unknown" : "failed")
            : "retry_scheduled",
          orderId,
          providerCode: candidate.providerCode,
          refundStatus: result.finalization?.status,
          error: summary
        };
      }

      const supplierOrderId = response && (typeof response.id === "string" || typeof response.id === "number")
        ? String(response.id).trim()
        : "";
      if (!supplierOrderId || supplierOrderId.length > 200) {
        const error = { code: "PACKETUP_ORDER_ID_MISSING", outcomeUnknown: true };
        await settleUnknown(pool, job, owner, attemptId, error);
        return { status: "unknown", orderId, providerCode: candidate.providerCode, error: error.code };
      }

      const completed = await settleSubmitted(pool, job, owner, attemptId, supplierOrderId);
      return {
        status: "submitted",
        orderId,
        providerCode: candidate.providerCode,
        supplierOrderId: completed.supplier_order_id
      };
    }
  });
}

module.exports = {
  createSupplierOutboxWorker,
  parsePayload,
  normalizeCandidates
};
