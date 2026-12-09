"use strict";

const fs = require("node:fs");
const path = require("node:path");

const RETENTION_DAYS = 15;
const CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000;
const CLEANUP_BATCH_SIZE = 100;

/**
 * Remove payment proof images 15 days after a deposit is reviewed.
 * Each file is handled in its own database transaction so a later filesystem
 * error cannot roll back database updates for files already removed.
 */
async function cleanupExpiredDepositProofs(pool, uploadDir, { batchSize = CLEANUP_BATCH_SIZE } = {}) {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 1000) {
    throw new TypeError("Invalid cleanup batch size");
  }

  const client = await pool.connect();
  let removed = 0;
  try {
    while (removed < batchSize) {
      await client.query("BEGIN");
      try {
        const expired = await client.query(
          "SELECT id, proof_file\n" +
          "FROM wallet_deposits\n" +
          "WHERE status IN ('Completed','Approved','Rejected')\n" +
          "AND COALESCE(reviewed_at, created_at) <= NOW() - INTERVAL '15 days'\n" +
          "AND proof_file <> ''\n" +
          "ORDER BY COALESCE(reviewed_at, created_at), id\n" +
          "LIMIT 1\n" +
          "FOR UPDATE SKIP LOCKED"
        );

        if (!expired.rowCount) {
          await client.query("COMMIT");
          break;
        }

        const row = expired.rows[0];
        const filename = String(row.proof_file || "");
        if (path.basename(filename) !== filename || filename.includes("\\") || filename.includes("\0")) {
          throw new Error("Unsafe deposit proof filename for deposit " + row.id);
        }

        try {
          await fs.promises.unlink(path.join(uploadDir, filename));
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }

        await client.query(
          "UPDATE wallet_deposits SET proof_file='' WHERE id=$1",
          [row.id]
        );
        await client.query("COMMIT");
        removed++;
      } catch (error) {
        try { await client.query("ROLLBACK"); } catch (_) {}
        throw error;
      }
    }
    return { removed };
  } finally {
    client.release();
  }
}

/**
 * Drain expired proofs in small transactions. Each pass handles at most 100
 * rows, then yields to the event loop before checking for another batch.
 * This prevents a fixed per-run cap from allowing a backlog to accumulate.
 */
function scheduleDepositProofCleanup(pool, uploadDir, {
  intervalMs = CLEANUP_INTERVAL_MS,
  logger = console
} = {}) {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    let totalRemoved = 0;
    try {
      while (true) {
        const result = await cleanupExpiredDepositProofs(pool, uploadDir, {
          batchSize: CLEANUP_BATCH_SIZE
        });
        totalRemoved += result.removed;
        if (result.removed < CLEANUP_BATCH_SIZE) break;
        await new Promise(resolve => setImmediate(resolve));
      }
      if (totalRemoved > 0) {
        logger.info("Expired deposit proof files removed:", totalRemoved);
      }
    } catch (error) {
      logger.error("Deposit proof retention cleanup failed:", error.message);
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
  cleanupExpiredDepositProofs,
  scheduleDepositProofCleanup
};
