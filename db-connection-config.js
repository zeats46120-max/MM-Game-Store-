"use strict";

const VERIFY_FULL_EQUIVALENT_MODES = new Set(["prefer", "require", "verify-ca"]);

/**
 * Keep node-postgres' current certificate-and-hostname verification semantics
 * explicit in DATABASE_URL, avoiding deprecated sslmode aliases before pg 9.
 *
 * pg-connection-string 2.x currently treats prefer/require/verify-ca as
 * verify-full aliases unless libpq compatibility is enabled. Mapping them
 * explicitly prevents a future pg 9 upgrade from silently weakening TLS.
 */
function normalizeDatabaseConnectionString(connectionString) {
  if (typeof connectionString !== "string" || connectionString.length === 0) {
    return connectionString;
  }

  let parsed;
  try {
    parsed = new URL(connectionString);
  } catch (_error) {
    // Leave validation of malformed/driver-specific values to node-postgres.
    return connectionString;
  }

  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    return connectionString;
  }

  const sslMode = parsed.searchParams.get("sslmode");
  if (!sslMode || !VERIFY_FULL_EQUIVALENT_MODES.has(sslMode.toLowerCase())) {
    return connectionString;
  }

  parsed.searchParams.set("sslmode", "verify-full");
  return parsed.toString();
}

module.exports = { normalizeDatabaseConnectionString };
