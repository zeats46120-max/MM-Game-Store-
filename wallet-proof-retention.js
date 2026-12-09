"use strict";

const fs = require("node:fs");
const path = require("node:path");

const RETENTION_DAYS = 15;
const CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000;
const CLEANUP_BATCH_SIZE = 100;

async function cleanupExpiredProofRows(pool, uploadDir, {
  table,
  ageExpression,
  batchSize = CLEANUP_BATCH_SIZE
}) {
  if (!["orders", "wallet_deposits"].includes(table)) {
    throw new TypeError("Invalid proof table");
  }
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
        const filename = String(row.proof_file || "");
        if (path.basename(filename) !== filename || filename.includes("\\") || filename.includes("\0")) {
          throw new Error("Unsafe " + table + " proof filename for record " + row.id);
        }

        try {
          await fs.promises.unlink(path.join(uploadDir, filename));
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }

        await client.query(
          "UPDATE " + table + " SET proof_file='' WHERE id=$1",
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
 * Deposit proofs expire 15 days after review (or creation if already reviewed
 * data has no reviewed_at timestamp). Pending deposits are never selected.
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
 * selected. Only the proof reference is cleared; the order/financial record stays.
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
  logger = console
} = {}) {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    let depositsRemoved = 0;
    let ordersRemoved = 0;
    try {
      for (const [label, cleanup] of [
        ["deposit", cleanupExpiredDepositProofs],
        ["order", cleanupExpiredOrderProofs]
      ]) {
        let total = 0;
        while (true) {
          const result = await cleanup(pool, uploadDir, { batchSize: CLEANUP_BATCH_SIZE });
          total += result.removed;
          if (result.removed < CLEANUP_BATCH_SIZE) break;
          await new Promise(resolve => setImmediate(resolve));
        }
        if (label === "deposit") depositsRemoved = total;
        else ordersRemoved = total;
      }
      if (depositsRemoved || ordersRemoved) {
        logger.info("Expired proof files removed:", {
          deposits: depositsRemoved,
          orders: ordersRemoved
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
  cleanupExpiredDepositProofs,
  cleanupExpiredOrderProofs,
  scheduleDepositProofCleanup
};
