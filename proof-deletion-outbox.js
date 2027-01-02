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

async function runVersionedMigration(pool, { version, lockId, sql }) {
  if (!pool || typeof pool.connect !== "function") throw new TypeError("A PostgreSQL pool is required");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout='5s'");
    await client.query("SET LOCAL statement_timeout='120s'");
    await client.query("SELECT pg_advisory_xact_lock(74125, " + Number(lockId) + ")");
    await client.query(`
      CREATE TABLE IF NOT EXISTS mmgs_schema_migrations (
        version TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    const applied = await client.query(
      "SELECT 1 FROM mmgs_schema_migrations WHERE version=$1",
      [version]
    );
    if (!applied.rowCount) {
      await client.query(sql);
      await client.query(
        "INSERT INTO mmgs_schema_migrations(version) VALUES($1) ON CONFLICT(version) DO NOTHING",
        [version]
      );
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function ensureProofDeletionOutboxSchema(pool) {
  const sql = fs.readFileSync(
    path.join(__dirname, "migrations", "0002_proof_deletion_outbox.sql"),
    "utf8"
  );
  return runVersionedMigration(pool, { version: "0002_proof_deletion_outbox", lockId: 2, sql });
}

async function ensureProofRetentionSchema(pool) {
  const sql = fs.readFileSync(
    path.join(__dirname, "migrations", "0003_proof_retention.sql"),
    "utf8"
  );
  return runVersionedMigration(pool, { version: "0003_proof_retention", lockId: 3, sql });
}

async function ensureLegacyApprovedProofRetentionSchema(pool) {
  const sql = fs.readFileSync(
    path.join(__dirname, "migrations", "0005_legacy_approved_deposit_proof_retention.sql"),
    "utf8"
  );
  return runVersionedMigration(pool, {
    version: "0005_legacy_approved_deposit_proof_retention", lockId: 5, sql
  });
}

async function enqueueExpiredProofDeletions(pool) {
  if (!pool || typeof pool.query !== "function") throw new TypeError("A PostgreSQL pool is required");
  const result = await pool.query(
    `INSERT INTO proof_deletion_outbox(source_table,source_record_id,storage_ref)
     SELECT 'orders',id,proof_file
     FROM orders
     WHERE status IN ('Completed','Rejected')
       AND proof_file IS NOT NULL
       AND proof_file ~ '[^[:space:]]'
       AND proof_retention_at <= NOW() - INTERVAL '15 days'
     UNION ALL
     SELECT 'wallet_deposits',id,proof_file
     FROM wallet_deposits
     WHERE status IN ('Approved','Completed','Rejected')
       AND proof_file IS NOT NULL
       AND proof_file ~ '[^[:space:]]'
       AND proof_retention_at <= NOW() - INTERVAL '15 days'
     ON CONFLICT(source_table,source_record_id,storage_ref) DO UPDATE
     SET status='pending',
         attempts=0,
         available_at=NOW(),
         locked_until=NULL,
         lease_token=NULL,
         last_error_code=NULL,
         completed_at=NULL,
         updated_at=NOW()
     WHERE proof_deletion_outbox.status='cancelled'`
  );
  return result.rowCount;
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
       LIMIT $1
       FOR UPDATE SKIP LOCKED
     )
     UPDATE proof_deletion_outbox AS jobs
     SET status='processing',
         attempts=jobs.attempts+1,
         locked_until=NOW()+($2::double precision * INTERVAL '1 second'),
         lease_token=md5(random()::text || clock_timestamp()::text || jobs.id::text || pg_backend_pid()::text),
         updated_at=NOW()
     FROM candidates
     WHERE jobs.id=candidates.id
     RETURNING jobs.id,jobs.source_table,jobs.source_record_id,jobs.storage_ref,jobs.attempts,jobs.lease_token`,
    [batchSize, leaseSeconds]
  );

  const result = { claimed: claimed.rowCount, completed: 0, cancelled: 0, retried: 0, dead: 0 };
  for (const job of claimed.rows) {
    let client;
    try {
      client = await pool.connect();
      await client.query("BEGIN");
      if (String(job.source_record_id) !== "-1") {
        const table = job.source_table === "orders" ? "orders" :
          job.source_table === "wallet_deposits" ? "wallet_deposits" : null;
        if (!table) throw new Error("INVALID_OUTBOX_SOURCE");
        // Hold the source row lock until deletion is committed. A concurrent
        // status change cannot turn a Pending record into a deletion race.
        const source = await client.query(
          `SELECT status,proof_file,proof_retention_at,
                  (proof_retention_at <= NOW() - INTERVAL '15 days') AS retention_expired
           FROM ${table} WHERE id=$1 FOR UPDATE`,
          [job.source_record_id]
        );
        const row = source.rows[0];
        const terminalStatuses = table === "wallet_deposits"
          ? ["Approved","Completed","Rejected"]
          : ["Completed","Rejected"];
        const stillEligible = !row || (
          terminalStatuses.includes(row.status) &&
          row.proof_file === job.storage_ref &&
          row.retention_expired === true
        );
        if (!stillEligible) {
          const cancelled = await client.query(
            `UPDATE proof_deletion_outbox
             SET status='cancelled',locked_until=NULL,lease_token=NULL,updated_at=NOW()
             WHERE id=$1 AND status='processing' AND lease_token=$2
             RETURNING id`,
            [job.id, job.lease_token]
          );
          await client.query("COMMIT");
          if (cancelled.rowCount === 1) result.cancelled += 1;
          continue;
        }
      }

      await storage.deleteReference(job.storage_ref);
      const completed = await client.query(
        `UPDATE proof_deletion_outbox
         SET status='completed',locked_until=NULL,lease_token=NULL,completed_at=NOW(),
             updated_at=NOW(),last_error_code=NULL
         WHERE id=$1 AND status='processing' AND lease_token=$2
         RETURNING id`,
        [job.id, job.lease_token]
      );
      await client.query("COMMIT");
      if (completed.rowCount === 1) result.completed += 1;
    } catch (error) {
      if (client) await client.query("ROLLBACK").catch(() => {});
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
             locked_until=NULL,lease_token=NULL,last_error_code=$5,updated_at=NOW()
         WHERE id=$1 AND status='processing' AND lease_token=$6
         RETURNING status`,
        [job.id,maxAttempts,maxBackoffSeconds,baseBackoffSeconds,code,job.lease_token]
      );
      if (updated.rows[0]?.status === "dead") result.dead += 1;
      else if (updated.rows[0]?.status === "pending") result.retried += 1;
    } finally {
      client?.release();
    }
  }
  return result;
}

module.exports = { DEFAULTS, ensureProofDeletionOutboxSchema, ensureProofRetentionSchema, ensureLegacyApprovedProofRetentionSchema, enqueueExpiredProofDeletions, processProofDeletionBatch };
