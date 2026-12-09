"use strict";

const fs = require("node:fs");
const path = require("node:path");

const RETENTION_DAYS = 15;
const CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000;

/**
 * Remove payment proof images 15 days after a deposit is reviewed.
 * Deposit rows and wallet transaction history are retained; only proof files
 * are removed. Pending deposits are never selected.
 */
async function cleanupExpiredDepositProofs(pool, uploadDir, { batchSize = 100 } = {}) {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 1000) {
    throw new TypeError("Invalid cleanup batch size");
  }

  const client = await pool.connect();
  let removed = 0;
  try {
    await client.query("BEGIN");
    const expired = await client.query(
      `SELECT id, proof_file
       FROM wallet_deposits
       WHERE status IN ('Completed','Approved','Rejected')
         AND COALESCE(reviewed_at, created_at) <= NOW() - INTERVAL '15 days'
         AND proof_file <> ''
       ORDER BY COALESCE(reviewed_at, created_at), id
       FOR UPDATE SKIP LOCKED
       LIMIT $1`,
      [batchSize]
    );

    for (const row of expired.rows) {
      const filename = String(row.proof_file || "");
      if (filename) {
        if (path.basename(filename) !== filename || filename.includes("\\") || filename.includes("\0")) {
          throw new Error("Unsafe deposit proof filename for deposit " + row.id);
        }
        try {
          await fs.promises.unlink(path.join(uploadDir, filename));
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
      }
      await client.query(
        "UPDATE wallet_deposits SET proof_file='' WHERE id=$1",
        [row.id]
      );
      removed++;
    }

    await client.query("COMMIT");
    return { removed };
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch (_) {}
    throw error;
  } finally {
    client.release();
  }
}

function scheduleDepositProofCleanup(pool, uploadDir, {
  intervalMs = CLEANUP_INTERVAL_MS,
  logger = console
} = {}) {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      const result = await cleanupExpiredDepositProofs(pool, uploadDir);
      if (result.removed > 0) {
        logger.info("Expired deposit proof files removed:", result.removed);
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
