"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { parseProofStorageReference } = require("./proof-storage/references");
const { lockProofStorageReference } = require("./proof-storage/reference-lock");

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
  await pool.query(`
    CREATE TABLE IF NOT EXISTS proof_storage_orphan_outbox (
      id BIGSERIAL PRIMARY KEY,
      storage_ref TEXT NOT NULL UNIQUE,
      attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
      last_error_code TEXT,
      next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS proof_storage_orphan_outbox_created_idx
    ON proof_storage_orphan_outbox(created_at,id)
  `);

}


/**
 * Drain durable deletion intents. The outbox row remains until unlink succeeds
 * or the file is already absent. A crash after unlink is safe: the retry sees
 * ENOENT and removes the same outbox row.
 */
async function drainProofDeletionOutbox(pool, uploadDir, {
  batchSize = CLEANUP_BATCH_SIZE,
  logger = console,
  storage = null
} = {}) {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 1000) {
    throw new TypeError("Invalid outbox batch size");
  }

  const client = await pool.connect();
  let deleted = 0;
  let failed = 0;
  let processed = 0;
  try {
    while (processed < batchSize) {
      await client.query("BEGIN");
      try {
        const result = await client.query(
          "SELECT id,source_table,source_record_id,storage_ref " +
          "FROM proof_deletion_outbox WHERE next_attempt_at <= NOW() ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED"
        );
        if (!result.rowCount) {
          await client.query("COMMIT");
          break;
        }

        const row = result.rows[0];
        try {
          if (!ALLOWED_TABLES.has(row.source_table)) {
            const error = new Error("Invalid proof deletion source table");
            error.code = "UNSAFE_REFERENCE";
            throw error;
          }
          const reference = parseProofStorageReference(
            row.storage_ref, row.source_table, row.source_record_id
          );
          if (reference.driver === "local") {
            try {
              await fs.promises.unlink(path.join(uploadDir, reference.key));
            } catch (error) {
              if (error.code !== "ENOENT") throw error;
            }
          } else {
            if (!storage || typeof storage.delete !== "function") {
              const error = new Error("S3 proof storage is not configured for outbox deletion");
              error.code = "STORAGE_UNAVAILABLE";
              throw error;
            }
            await storage.delete({ key: reference.key });
          }

          await client.query("DELETE FROM proof_deletion_outbox WHERE id=$1", [row.id]);
          await client.query("COMMIT");
          deleted++;
        } catch (error) {
          const code = String(error.code || "DELETE_FAILED").slice(0, 64);
          await client.query(
            "UPDATE proof_deletion_outbox SET attempts=attempts+1,last_error_code=$2,next_attempt_at=NOW()+INTERVAL '15 minutes' WHERE id=$1",
            [row.id, code]
          );
          await client.query("COMMIT");
          failed++;
          logger.error?.("Proof deletion deferred for retry:", {
            source: row.source_table,
            errorCode: code
          });
        }
        processed++;
      } catch (error) {
        try { await client.query("ROLLBACK"); } catch (_) {}
        throw error;
      }
    }
    return { deleted, failed, processed };
  } finally {
    client.release();
  }
}


async function enqueueProofStorageOrphan(pool, storageReference) {
  const reference = parseProofStorageReference(storageReference, "orphan", 0);
  if (reference.driver !== "s3") {
    throw new TypeError("Only S3 object references can enter the orphan outbox");
  }
  await pool.query(
    "INSERT INTO proof_storage_orphan_outbox(storage_ref) VALUES($1) ON CONFLICT(storage_ref) DO NOTHING",
    [reference.reference]
  );
}

async function drainProofStorageOrphanOutbox(pool, {
  storage = null,
  batchSize = CLEANUP_BATCH_SIZE,
  logger = console
} = {}) {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 1000) {
    throw new TypeError("Invalid orphan outbox batch size");
  }
  const client = await pool.connect();
  let deleted = 0;
  let failed = 0;
  let protectedCount = 0;
  let processed = 0;
  try {
    while (processed < batchSize) {
      await client.query("BEGIN");
      try {
        const result = await client.query(
          "SELECT id,storage_ref FROM proof_storage_orphan_outbox " +
          "WHERE next_attempt_at <= NOW() ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED"
        );
        if (!result.rowCount) {
          await client.query("COMMIT");
          break;
        }
        const row = result.rows[0];
        try {
          const reference = parseProofStorageReference(row.storage_ref, "orphan", row.id);
          // This lock is shared with every S3 proof-reference writer. Holding it
          // through the provider delete closes the EXISTS-check/delete race.
          await lockProofStorageReference(client, reference.reference);
          // Re-check both authoritative tables only after acquiring the shared
          // per-object lock; writers cannot insert this reference until commit.
          const linked = await client.query(
            "SELECT EXISTS (" +
            "SELECT 1 FROM orders WHERE proof_file=$1 " +
            "UNION ALL SELECT 1 FROM wallet_deposits WHERE proof_file=$1" +
            ") AS referenced",
            [reference.reference]
          );
          if (linked.rows[0]?.referenced === true) {
            await client.query("DELETE FROM proof_storage_orphan_outbox WHERE id=$1", [row.id]);
            await client.query("COMMIT");
            protectedCount++;
            processed++;
            continue;
          }
          if (!storage || typeof storage.delete !== "function") {
            const error = new Error("S3 proof storage is not configured for orphan deletion");
            error.code = "STORAGE_UNAVAILABLE";
            throw error;
          }
          await storage.delete({ key: reference.key });
          await client.query("DELETE FROM proof_storage_orphan_outbox WHERE id=$1", [row.id]);
          await client.query("COMMIT");
          deleted++;
        } catch (error) {
          const code = String(error.code || "DELETE_FAILED").slice(0, 64);
          await client.query(
            "UPDATE proof_storage_orphan_outbox SET attempts=attempts+1,last_error_code=$2,next_attempt_at=NOW()+INTERVAL '15 minutes' WHERE id=$1",
            [row.id, code]
          );
          await client.query("COMMIT");
          failed++;
          logger.error?.("Orphan proof deletion deferred for retry:", { errorCode: code });
        }
        processed++;
      } catch (error) {
        try { await client.query("ROLLBACK"); } catch (_) {}
        throw error;
      }
    }
    return { deleted, failed, protected: protectedCount, processed };
  } finally {
    client.release();
  }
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
        const reference = parseProofStorageReference(row.proof_file, table, row.id);
        await client.query(
          "INSERT INTO proof_deletion_outbox(source_table,source_record_id,storage_ref) " +
          "VALUES($1,$2,$3) ON CONFLICT(source_table,source_record_id,storage_ref) DO NOTHING",
          [table, row.id, reference.reference]
        );
        const updated = await client.query(
          "UPDATE " + table + " SET proof_file='' WHERE id=$1 AND proof_file=$2",
          [row.id, reference.reference]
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
  let activeRun = Promise.resolve();
  const execute = async () => {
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
      const orphanRetry = await drainProofStorageOrphanOutbox(pool, {
        batchSize: CLEANUP_BATCH_SIZE,
        logger,
        storage
      });
      failed += orphanRetry.failed;
      if (queued || depositsRemoved || ordersRemoved || failed || retry.deleted || orphanRetry.deleted) {
        logger.info("Proof retention cleanup:", {
          queued,
          deleted: depositsRemoved + ordersRemoved + retry.deleted + orphanRetry.deleted,
          failed
        });
      }
    } catch (error) {
      logger.error("Proof retention cleanup failed:", error.message);
    } finally {
      running = false;
    }
  };

  const run = () => {
    if (running) return activeRun;
    activeRun = execute();
    return activeRun;
  };

  void run();
  const timer = setInterval(() => { void run(); }, intervalMs);
  timer.unref?.();
  return async () => {
    clearInterval(timer);
    await activeRun;
  };
}

module.exports = {
  RETENTION_DAYS,
  CLEANUP_INTERVAL_MS,
  runProofRetentionMigration,
  drainProofDeletionOutbox,
  enqueueProofStorageOrphan,
  drainProofStorageOrphanOutbox,
  cleanupExpiredDepositProofs,
  cleanupExpiredOrderProofs,
  scheduleDepositProofCleanup
};
