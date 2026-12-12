"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { parseProofReference } = require("./proof-storage");

const RETENTION_DAYS = 15;
const CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000;
const CLEANUP_BATCH_SIZE = 100;
const ALLOWED_TABLES = new Set(["orders", "wallet_deposits"]);

async function runProofRetentionMigration(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS proof_deletion_outbox (
      id BIGSERIAL PRIMARY KEY,
      source_table TEXT NOT NULL CHECK(source_table IN ('orders','wallet_deposits')),
      source_record_id BIGINT NOT NULL,
      storage_ref TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
      last_error_code TEXT,
      next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE(source_table,source_record_id,storage_ref)
    )
  `);
  await pool.query(`
    ALTER TABLE proof_deletion_outbox
    ADD COLUMN IF NOT EXISTS next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS proof_deletion_outbox_created_idx
    ON proof_deletion_outbox(created_at,id)
  `);
}

function validateLocalProofReference(value, table, id) {
  const filename = String(value || "");
  if (!filename || path.basename(filename) !== filename ||
      filename.includes("\\") || filename.includes("\0") ||
      filename === "." || filename === "..") {
    const error = new Error("Unsafe " + table + " proof reference for record " + id);
    error.code = "UNSAFE_REFERENCE";
    throw error;
  }
  return filename;
}

function validateProofReference(value, table, id) {
  const reference = String(value || "");
  if (reference.startsWith("s3:")) {
    try {
      const parsed = parseProofReference(reference);
      if (parsed.driver !== "s3") throw new Error("Wrong proof backend");
      return reference;
    } catch (_) {
      const error = new Error("Unsafe " + table + " proof reference for record " + id);
      error.code = "UNSAFE_REFERENCE";
      throw error;
    }
  }
  return validateLocalProofReference(reference, table, id);
}

/**
 * Drain durable deletion intents. The outbox row remains until the selected
 * backend confirms deletion. Local ENOENT is treated as successful deletion.
 */
async function drainProofDeletionOutbox(pool, uploadDir, {
  batchSize = CLEANUP_BATCH_SIZE,
  logger = console,
  storage = null
} = {}) {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 1000) {
    throw new TypeError("Invalid outbox batch size");
  }
  let deleted = 0;
  let failed = 0;
  let processed = 0;
  while (processed < batchSize) {
    const client = await pool.connect();
    let row = null;
    try {
      await client.query("BEGIN");
      const result = await client.query(
        "SELECT id,source_table,source_record_id,storage_ref " +
        "FROM proof_deletion_outbox WHERE next_attempt_at <= NOW() ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED"
      );
      if (!result.rowCount) {
        await client.query("COMMIT");
        break;
      }
      row = result.rows[0];
      await client.query(
        "UPDATE proof_deletion_outbox SET next_attempt_at=NOW()+make_interval(mins => 15) WHERE id=$1",
        [row.id]
      );
      await client.query("COMMIT");
    } catch (error) {
      try { await client.query("ROLLBACK"); } catch (_) {}
      throw error;
    } finally {
      client.release();
    }
    if (!row) break;
    try {
      if (!ALLOWED_TABLES.has(row.source_table)) {
        const error = new Error("Invalid proof deletion source table");
        error.code = "UNSAFE_REFERENCE";
        throw error;
      }
      if (storage) {
        await storage.deleteReference(row.storage_ref);
      } else {
        const filename = validateLocalProofReference(row.storage_ref, row.source_table, row.source_record_id);
        try { await fs.promises.unlink(path.join(uploadDir, filename)); }
        catch (error) { if (error.code !== "ENOENT") throw error; }
      }
      await pool.query("DELETE FROM proof_deletion_outbox WHERE id=$1 AND storage_ref=$2", [row.id, row.storage_ref]);
      deleted++;
    } catch (error) {
      const code = String(error.code || "DELETE_FAILED").slice(0, 64);
      try {
        await pool.query(
          "UPDATE proof_deletion_outbox SET attempts=attempts+1,last_error_code=$2,next_attempt_at=NOW()+make_interval(mins => 15) WHERE id=$1",
          [row.id, code]
        );
      } catch (updateError) {
        logger.error?.("Proof deletion retry metadata update failed:", {
          source: row.source_table, errorCode: String(updateError.code || "OUTBOX_UPDATE_FAILED").slice(0, 64)
        });
      }
      failed++;
      logger.error?.("Proof deletion deferred for retry:", { source: row.source_table, errorCode: code });
    }
    processed++;
  }
  return { deleted, failed, processed };
}

async function cleanupExpiredProofRows(pool, uploadDir, {
  table,
  ageExpression,
  batchSize = CLEANUP_BATCH_SIZE,
  logger = console,
  storage = null
}) {
  if (!ALLOWED_TABLES.has(table)) throw new TypeError("Invalid proof table");
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 1000) {
    throw new TypeError("Invalid cleanup batch size");
  }

  const client = await pool.connect();
  let queued = 0;
  try {
    while (queued < batchSize) {
      await client.query("BEGIN");
      try {
        const expired = await client.query(
          "SELECT id, proof_file FROM " + table + "\n" +
          "WHERE status <> 'Pending'\n" +
          "AND " + ageExpression + " <= NOW() - INTERVAL '15 days'\n" +
          "AND proof_file IS NOT NULL AND proof_file <> ''\n" +
          "ORDER BY " + ageExpression + ", id\n" +
          "LIMIT 1 FOR UPDATE SKIP LOCKED"
        );

        if (!expired.rowCount) {
          await client.query("COMMIT");
          break;
        }

        const row = expired.rows[0];
        const filename = validateProofReference(row.proof_file, table, row.id);
        await client.query(
          "INSERT INTO proof_deletion_outbox(source_table,source_record_id,storage_ref) " +
          "VALUES($1,$2,$3) ON CONFLICT(source_table,source_record_id,storage_ref) DO NOTHING",
          [table, row.id, filename]
        );
        const updated = await client.query(
          "UPDATE " + table + " SET proof_file='' WHERE id=$1 AND proof_file=$2",
          [row.id, filename]
        );
        if (updated.rowCount !== 1) {
          throw new Error("Proof reference changed while locked for " + table + " record " + row.id);
        }
        await client.query("COMMIT");
        queued++;
      } catch (error) {
        try { await client.query("ROLLBACK"); } catch (_) {}
        throw error;
      }
    }
  } finally {
    client.release();
  }

  const drained = await drainProofDeletionOutbox(pool, uploadDir, {
    batchSize,
    logger,
    storage
  });
  return { removed: drained.deleted, queued, failed: drained.failed };
}

/**
 * Deposit proofs expire 15 days after review (or creation if reviewed_at is null).
 * Pending deposits are never selected. Deletion is queued transactionally.
 */
function cleanupExpiredDepositProofs(pool, uploadDir, options = {}) {
  return cleanupExpiredProofRows(pool, uploadDir, {
    ...options,
    table: "wallet_deposits",
    ageExpression: "COALESCE(reviewed_at, created_at)"
  });
}

/**
 * Order proofs expire 15 days after order creation. Pending orders are never
 * selected. Deletion changes only the proof reference and durable outbox.
 */
function cleanupExpiredOrderProofs(pool, uploadDir, options = {}) {
  return cleanupExpiredProofRows(pool, uploadDir, {
    ...options,
    table: "orders",
    ageExpression: "created_at"
  });
}

function scheduleDepositProofCleanup(pool, uploadDir, {
  intervalMs = CLEANUP_INTERVAL_MS,
  logger = console,
  storage = null
} = {}) {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    let depositsRemoved = 0;
    let ordersRemoved = 0;
    let queued = 0;
    let failed = 0;
    try {
      for (const [label, cleanup] of [
        ["deposit", cleanupExpiredDepositProofs],
        ["order", cleanupExpiredOrderProofs]
      ]) {
        let total = 0;
        while (true) {
          const result = await cleanup(pool, uploadDir, {
            batchSize: CLEANUP_BATCH_SIZE,
            logger,
            storage
          });
          total += result.removed;
          queued += result.queued;
          failed += result.failed;
          if (result.queued < CLEANUP_BATCH_SIZE) break;
          await new Promise(resolve => setImmediate(resolve));
        }
        if (label === "deposit") depositsRemoved = total;
        else ordersRemoved = total;
      }
      // Also retry old intents even when there are no newly expired rows.
      const retry = await drainProofDeletionOutbox(pool, uploadDir, {
        batchSize: CLEANUP_BATCH_SIZE,
        logger,
        storage
      });
      depositsRemoved += 0;
      ordersRemoved += 0;
      failed += retry.failed;
      if (queued || depositsRemoved || ordersRemoved || failed || retry.deleted) {
        logger.info("Proof retention cleanup:", {
          queued,
          deleted: depositsRemoved + ordersRemoved + retry.deleted,
          failed
        });
      }
    } catch (error) {
      logger.error("Proof retention cleanup failed:", error.message);
    } finally {
      running = false;
    }
  };

  void run();
  const timer = setInterval(run, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

module.exports = {
  RETENTION_DAYS,
  CLEANUP_INTERVAL_MS,
  runProofRetentionMigration,
  drainProofDeletionOutbox,
  cleanupExpiredDepositProofs,
  cleanupExpiredOrderProofs,
  scheduleDepositProofCleanup
};
