"use strict";

require("dotenv").config();

const { Pool } = require("pg");
const { createS3ProofStorageFromEnv } = require("../proof-storage/s3");
const { reconcileProofStorage } = require("../proof-storage/reconcile");

async function main() {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
  const driver = String(process.env.PROOF_STORAGE_DRIVER || "").trim().toLowerCase();
  if (driver !== "s3") throw new Error("PROOF_STORAGE_DRIVER=s3 is required for reconciliation");

  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    max: 2,
    connectionTimeoutMillis: 10000,
    idleTimeoutMillis: 10000,
    options: "-c default_transaction_read_only=on"
  });
  let storage;
  try {
    storage = createS3ProofStorageFromEnv();
    const summary = await reconcileProofStorage({ pool, storage });
    process.stdout.write(JSON.stringify({
      generatedAt: new Date().toISOString(),
      ...summary
    }, null, 2) + "\n");
  } finally {
    storage?.close?.();
    await pool.end();
  }
}

main().catch(error => {
  process.stderr.write("Proof reconciliation failed: " +
    String(error.code || error.name || "ERROR").slice(0, 64) + "\n");
  process.exitCode = 1;
});
