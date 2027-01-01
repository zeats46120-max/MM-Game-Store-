"use strict";

require("dotenv").config();

const os = require("node:os");
const { Pool } = require("pg");
const { createPacketUpClient } = require("./suppliers/packetup-client");
const { createSupplierOutboxWorker } = require("./supplier-outbox-worker");
const { processNextPacketUpWebhookEvent } = require("./suppliers/packetup-webhook-processor");
const { runOrderRefundLedgerMigration } = require("./order-refunds");
const { createPoolCloseOnce } = require("./pool-close-once");

if (process.env.ENABLE_SUPPLIER_WORKER !== "true") {
  throw new Error("Supplier worker is disabled. Set ENABLE_SUPPLIER_WORKER=true only after staging approval.");
}
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
if (!process.env.PACKETUP_API_KEY || !process.env.PACKETUP_API_SECRET) {
  throw new Error("PacketUP credentials are required before enabling the supplier worker");
}

const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 3 });
const closePoolOnce = createPoolCloseOnce(pool);
pool.on("error", error => {
  console.error("Supplier worker database pool error:", error.code || "DATABASE_ERROR");
});

const packetup = createPacketUpClient({
  apiKey: process.env.PACKETUP_API_KEY,
  secret: process.env.PACKETUP_API_SECRET
});
const workerId = (process.env.SUPPLIER_WORKER_ID || os.hostname() + ":" + process.pid).slice(0, 128);
const worker = createSupplierOutboxWorker({
  pool,
  clients: { PACKETUP: packetup },
  workerId,
  leaseSeconds: 60,
  retryDelaySeconds: 15
});

let stopping = false;
process.once("SIGTERM", () => { stopping = true; });
process.once("SIGINT", () => { stopping = true; });

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function main() {
  await runOrderRefundLedgerMigration(pool);
  console.log("Supplier outbox worker started; PacketUP adapter configured.");
  try {
    while (!stopping) {
      try {
        const webhookResult = await processNextPacketUpWebhookEvent(pool);
        const result = await worker.runOnce();
        if (webhookResult.status === "idle" && result.status === "idle") await delay(2000);
        else if (webhookResult.status === "unknown") {
          console.error("Supplier webhook requires reconciliation:", webhookResult.reason || "UNKNOWN");
        }
        if (result.status === "unknown") {
          console.error("Supplier order requires reconciliation:", result.reason || "UNKNOWN");
        }
      } catch (error) {
        console.error("Supplier worker cycle failed:", error.code || "WORKER_ERROR");
        await delay(5000);
      }
    }
  } finally {
    await closePoolOnce();
    console.log("Supplier outbox worker stopped.");
  }
}

main().catch(async error => {
  console.error("Supplier worker stopped:", error.code || error.message || "WORKER_ERROR");
  await closePoolOnce().catch(() => {});
  process.exitCode = 1;
});
