"use strict";

require("dotenv").config();

const path = require("node:path");
const { Pool } = require("pg");
const { createS3ProofStorageFromEnv } = require("../proof-storage/s3");
const { migrateLocalProofReferences } = require("../proof-storage/migrate");

function sameDatabaseTarget(left, right) {
  if (!left || !right) return false;
  try {
    const a = new URL(left);
    const b = new URL(right);
    const protocol = value => value === "postgresql:" ? "postgres:" : value;
    const port = value => value.port || "5432";
    const database = value => decodeURIComponent(value.pathname.replace(/^\\/+/, ""));
    return protocol(a.protocol) === protocol(b.protocol) &&
      a.hostname.toLowerCase() === b.hostname.toLowerCase() &&
      port(a) === port(b) &&
      database(a) === database(b);
  } catch (_) {
    return String(left) === String(right);
  }
}

function parseArgs(argv) {
  const options = { apply: false, limit: 100 };
  for (const arg of argv) {
    if (arg === "--apply") options.apply = true;
    else if (arg.startsWith("--limit=")) options.limit = Number(arg.slice("--limit=".length));
    else throw new Error("Unsupported argument");
  }
  if (!Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > 1000) {
    throw new Error("Invalid batch limit");
  }
  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  let connectionString = process.env.DATABASE_URL;
  let storage = null;
  if (options.apply) {
    const migrationDatabaseUrl = process.env.PROOF_MIGRATION_DATABASE_URL;
    if (process.env.PROOF_MIGRATION_ENV !== "staging" ||
        process.env.PROOF_MIGRATION_ALLOW_WRITE !== "1" ||
        process.env.PROOF_MIGRATION_CONFIRM !== "I_UNDERSTAND_STAGING_ONLY" ||
        process.env.PROOF_STORAGE_DRIVER !== "s3" ||
        !migrationDatabaseUrl ||
        sameDatabaseTarget(migrationDatabaseUrl, process.env.DATABASE_URL)) {
      throw new Error("Apply mode requires a separate staging database URL, explicit staging flags, and S3 driver");
    }
    connectionString = migrationDatabaseUrl;
    storage = createS3ProofStorageFromEnv();
  }
  if (!connectionString) throw new Error("A database URL is required");

  const pool = new Pool({
    connectionString,
    max: 2,
    connectionTimeoutMillis: 10000,
    idleTimeoutMillis: 10000
  });
  try {
    const summary = await migrateLocalProofReferences({
      pool,
      uploadDir: path.join(__dirname, "..", "uploads"),
      storage,
      limit: options.limit,
      dryRun: !options.apply
    });
    process.stdout.write(JSON.stringify({
      generatedAt: new Date().toISOString(),
      ...summary
    }, null, 2) + "\n");
  } finally {
    storage?.close();
    await pool.end();
  }
}

main().catch(error => {
  process.stderr.write("Proof migration stopped: " +
    String(error.code || error.name || "ERROR").slice(0, 64) + "\n");
  process.exitCode = 1;
});
