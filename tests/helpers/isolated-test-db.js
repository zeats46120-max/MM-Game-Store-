"use strict";

const crypto = require("node:crypto");
const { Pool } = require("pg");

/**
 * Creates an isolated disposable PostgreSQL database derived from baseUrl
 * so parallel E2E tests never share mutable database state.
 * Keeps zero idle admin connections open while the test runs (important when
 * Termux CI starts PostgreSQL with max_connections=30).
 */
async function createIsolatedTestDatabase(baseUrl, prefix = "test") {
  const safePrefix = String(prefix || "test")
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, "_")
    .slice(0, 18);
  const suffix = `${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
  const dbName = `mmgs_${safePrefix}_${suffix}`;

  const adminUrl = new URL(baseUrl).toString();
  const createPool = new Pool({ connectionString: adminUrl, max: 1 });
  try {
    await createPool.query(`CREATE DATABASE "${dbName}"`);
  } finally {
    await createPool.end().catch(() => {});
  }

  const isolatedUrl = new URL(baseUrl);
  isolatedUrl.pathname = `/${dbName}`;

  return {
    dbName,
    databaseUrl: isolatedUrl.toString(),
    async cleanup() {
      const dropPool = new Pool({ connectionString: adminUrl, max: 1 });
      try {
        await dropPool.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      } catch (_) {
        await dropPool.query(
          "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()",
          [dbName]
        ).catch(() => {});
        await dropPool.query(`DROP DATABASE IF EXISTS "${dbName}"`).catch(() => {});
      } finally {
        await dropPool.end().catch(() => {});
      }
    }
  };
}

module.exports = {
  createIsolatedTestDatabase
};
