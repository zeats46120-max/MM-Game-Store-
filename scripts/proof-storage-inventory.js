"use strict";

require("dotenv").config();

const path = require("node:path");
const { Pool } = require("pg");
const { buildProofStorageInventory } = require("../proof-storage/inventory");

async function main() {
  if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL is required");
  }
  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    max: 2,
    connectionTimeoutMillis: 10000,
    idleTimeoutMillis: 10000,
    options: "-c default_transaction_read_only=on"
  });
  try {
    const summary = await buildProofStorageInventory({
      pool,
      uploadDir: path.join(__dirname, "..", "uploads")
    });
    // Deliberately emit counts only; never print filenames, IDs, or customer data.
    process.stdout.write(JSON.stringify({
      mode: "read-only",
      generatedAt: new Date().toISOString(),
      ...summary
    }, null, 2) + "\n");
  } finally {
    await pool.end();
  }
}

main().catch(error => {
  process.stderr.write("Proof inventory failed: " +
    String(error.code || error.name || "ERROR").slice(0, 64) + "\n");
  process.exitCode = 1;
});
