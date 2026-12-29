"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");

const MIGRATIONS_DIR = path.join(__dirname, "..", "migrations", "versioned");
const LOCK_NAMESPACE = 74125;
const LOCK_ID = 9001;
const MIGRATION_FILE_PATTERN = /^(\d{4,})_([a-z0-9_]+)\.sql$/;

async function discoverMigrations(directory = MIGRATIONS_DIR) {
  let entries;
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") {
      throw new Error(`Migration directory does not exist: ${directory}`, { cause: error });
    }
    throw error;
  }

  const migrations = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const match = entry.name.match(MIGRATION_FILE_PATTERN);
    if (!match) {
      if (/\.sql$/i.test(entry.name)) {
        throw new Error(`Invalid migration filename ${entry.name}; expected NNNN_lowercase_name.sql`);
      }
      continue;
    }
    const version = match[1];
    if (version.length > 32) {
      throw new Error(`Migration version in ${entry.name} exceeds the 32-character ledger limit`);
    }
    if (BigInt(version) <= 0n) {
      throw new Error(`Migration version in ${entry.name} must be greater than zero`);
    }
    const sql = await fs.readFile(path.join(directory, entry.name), "utf8");
    if (!sql.trim()) throw new Error(`Migration ${entry.name} is empty`);
    migrations.push({
      version,
      name: entry.name,
      sql,
      checksum: crypto.createHash("sha256").update(sql).digest("hex")
    });
  }

  migrations.sort((a, b) => {
    const left = BigInt(a.version);
    const right = BigInt(b.version);
    return left < right ? -1 : left > right ? 1 : 0;
  });
  for (let i = 1; i < migrations.length; i += 1) {
    if (BigInt(migrations[i - 1].version) === BigInt(migrations[i].version)) {
      throw new Error(`Duplicate migration version ${migrations[i].version}`);
    }
  }
  return migrations;
}

async function runMigrations({ client, migrations, logger = console }) {
  if (!client || typeof client.query !== "function") {
    throw new TypeError("A connected PostgreSQL client is required");
  }

  let locked = false;
  const applied = [];
  const skipped = [];

  try {
    const lockResult = await client.query(
      "SELECT pg_try_advisory_lock($1, $2) AS locked",
      [LOCK_NAMESPACE, LOCK_ID]
    );
    if (lockResult.rows?.[0]?.locked !== true) {
      throw new Error("Another migration run already holds the migration advisory lock");
    }
    locked = true;

    await client.query(`
      CREATE TABLE IF NOT EXISTS public.schema_migrations (
        version VARCHAR(32) PRIMARY KEY,
        name TEXT NOT NULL,
        checksum CHAR(64) NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    const result = await client.query(
      "SELECT version, name, checksum FROM public.schema_migrations ORDER BY version"
    );
    const existing = new Map();
    for (const row of result.rows || []) {
      const versionKey = BigInt(String(row.version)).toString();
      if (existing.has(versionKey)) {
        throw new Error(`Migration ledger contains duplicate numeric version ${versionKey}`);
      }
      existing.set(versionKey, row);
    }

    const repositoryVersions = new Set(
      migrations.map(migration => BigInt(migration.version).toString())
    );
    for (const [versionKey, row] of existing) {
      if (!repositoryVersions.has(versionKey)) {
        throw new Error(
          `Applied migration ${row.version} (${row.name}) is missing from the repository; refusing incomplete migration history`
        );
      }
    }

    let highestAppliedVersion = null;
    for (const versionKey of existing.keys()) {
      const numericVersion = BigInt(versionKey);
      if (highestAppliedVersion === null || numericVersion > highestAppliedVersion) {
        highestAppliedVersion = numericVersion;
      }
    }

    for (const migration of migrations) {
      const versionKey = BigInt(migration.version).toString();
      const previous = existing.get(versionKey);
      if (previous) {
        if (previous.name !== migration.name || previous.checksum !== migration.checksum) {
          throw new Error(
            `Applied migration ${migration.version} does not match repository file ${migration.name}; refusing checksum drift`
          );
        }
        skipped.push(migration.version);
        continue;
      }

      const numericVersion = BigInt(versionKey);
      if (highestAppliedVersion !== null && numericVersion < highestAppliedVersion) {
        throw new Error(
          `Migration ${migration.version} is older than already-applied version ${highestAppliedVersion}; refusing out-of-order migration`
        );
      }

      await client.query("BEGIN");
      try {
        await client.query("SET LOCAL lock_timeout = '5s'");
        await client.query("SET LOCAL statement_timeout = '120s'");
        await client.query(migration.sql);
        await client.query(
          "INSERT INTO public.schema_migrations(version, name, checksum) VALUES ($1, $2, $3)",
          [migration.version, migration.name, migration.checksum]
        );
        await client.query("COMMIT");
        applied.push(migration.version);
        existing.set(versionKey, {
          version: migration.version,
          name: migration.name,
          checksum: migration.checksum
        });
        if (highestAppliedVersion === null || numericVersion > highestAppliedVersion) {
          highestAppliedVersion = numericVersion;
        }
        logger.info?.(`Applied migration ${migration.version}: ${migration.name}`);
      } catch (error) {
        await client.query("ROLLBACK");
        throw new Error(`Migration ${migration.version} failed: ${error.message}`, { cause: error });
      }
    }
  } finally {
    if (locked) {
      await client.query("SELECT pg_advisory_unlock($1, $2)", [LOCK_NAMESPACE, LOCK_ID]);
    }
  }

  return { applied, skipped };
}

async function main(argv = process.argv.slice(2)) {
  require("dotenv").config();
  const migrations = await discoverMigrations();
  if (argv.includes("--dry-run")) {
    for (const migration of migrations) {
      process.stdout.write(`${migration.version} ${migration.name} sha256:${migration.checksum}\n`);
    }
    process.stdout.write(`Migration files discovered: ${migrations.length}; database unchanged.\n`);
    return;
  }

  const connectionString = process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("Set MIGRATION_DATABASE_URL (preferred) or DATABASE_URL");
  }

  const { Pool } = require("pg");
  const { normalizeDatabaseConnectionString } = require("../db-connection-config");
  const pool = new Pool({
    connectionString: normalizeDatabaseConnectionString(connectionString),
    max: 1,
    application_name: "mmgs-migration-runner"
  });
  let client;
  try {
    client = await pool.connect();
    const result = await runMigrations({ client, migrations });
    process.stdout.write(
      `Migration run complete. Applied: ${result.applied.length}; already applied: ${result.skipped.length}.\n`
    );
  } finally {
    client?.release();
    await pool.end();
  }
}

if (require.main === module) {
  main().catch(error => {
    process.stderr.write(`Migration runner failed: ${error.stack || error.message}\n`);
    process.exitCode = 1;
  });
}

module.exports = { discoverMigrations, runMigrations };
