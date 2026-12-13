"use strict";

const fs = require("node:fs");
const path = require("node:path");

const DEFAULTS = Object.freeze({
  batchSize: 10,
  leaseSeconds: 600,
  maxAttempts: 12,
  baseBackoffSeconds: 5,
  maxBackoffSeconds: 3600
});

async function ensureProofDeletionOutboxSchema(pool) {
  const sql = fs.readFileSync(
    path.join(__dirname, "migrations", "0002_proof_deletion_outbox.sql"),
    "utf8"
  );
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(74125, 2)");
    await client.query(sql);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function processProofDeletionBatch(options) {
  const {
    pool, storage,
    batchSize = DEFAULTS.batchSize,
    leaseSeconds = DEFAULTS.leaseSeconds,
    maxAttempts = DEFAULTS.maxAttempts,
    baseBackoffSeconds = DEFAULTS.baseBackoffSeconds,
    maxBackoffSeconds = DEFAULTS.maxBackoffSeconds
  } = options || {};

  if (!pool || typeof pool.query !== "function") throw new TypeError("A PostgreSQL pool is required");
  if (!storage || typeof storage.deleteReference !== "function") throw new TypeError("Proof storage deleteReference is required");
  for (const [name, value, min, max] of [
    ["batchSize", batchSize, 1, 100],
    ["leaseSeconds", leaseSeconds, 30, 3600],
    ["maxAttempts", maxAttempts, 1, 100],
    ["baseBackoffSeconds", baseBackoffSeconds, 1, 3600],
    ["maxBackoffSeconds", maxBackoffSeconds, 1, 86400]
  ]) {
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      throw new RangeError(name + " is outside its safe range");
    }
  }
  if (maxBackoffSeconds < baseBackoffSeconds) throw new RangeError("maxBackoffSeconds must be >= baseBackoffSeconds");

  const claimed = await pool.query(
    `WITH candidates AS (
       SELECT id
       FROM proof_deletion_outbox
       WHERE (status='pending' AND available_at <= NOW())
          OR (status='processing' AND locked_until <= NOW())
       ORDER BY available_at,id
       FOR UPDATE SKIP LOCKED
       LIMIT $1
     )
     UPDATE proof_deletion_outbox AS jobs
     SET status='processing',
         attempts=jobs.attempts+1,
         locked_until=NOW()+($2::double precision * INTERVAL '1 second'),
         updated_at=NOW()
     FROM candidates
     WHERE jobs.id=candidates.id
     RETURNING jobs.id,jobs.storage_ref,jobs.attempts`,
    [batchSize, leaseSeconds]
  );

  const result = { claimed: claimed.rowCount, completed: 0, retried: 0, dead: 0 };
  for (const job of claimed.rows) {
    try {
      await storage.deleteReference(job.storage_ref);
      await pool.query(
        `UPDATE proof_deletion_outbox
         SET status='completed',locked_until=NULL,completed_at=NOW(),
             updated_at=NOW(),last_error_code=NULL
         WHERE id=$1 AND status='processing'`,
        [job.id]
      );
      result.completed += 1;
    } catch (error) {
      const code = String(error?.code || "DELETE_FAILED")
        .replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 64);
      const updated = await pool.query(
        `UPDATE proof_deletion_outbox
         SET status=CASE WHEN attempts >= $2 THEN 'dead' ELSE 'pending' END,
             available_at=NOW()+(
               LEAST($3::double precision,
                 $4::double precision * POWER(2::double precision,GREATEST(attempts-1,0)))
               * INTERVAL '1 second'
             ),
             locked_until=NULL,last_error_code=$5,updated_at=NOW()
         WHERE id=$1 AND status='processing'
         RETURNING status`,
        [job.id,maxAttempts,maxBackoffSeconds,baseBackoffSeconds,code]
      );
      if (updated.rows[0]?.status === "dead") result.dead += 1;
      else result.retried += 1;
    }
  }
  return result;
}

module.exports = { DEFAULTS, ensureProofDeletionOutboxSchema, processProofDeletionBatch };
