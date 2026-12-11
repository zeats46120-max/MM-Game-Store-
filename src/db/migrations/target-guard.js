"use strict";

const REQUIRED_ENVIRONMENT = "staging";
const REQUIRED_CONFIRMATION = "I_UNDERSTAND_STAGING_ONLY";
const TARGET_OVERRIDE_PARAMETERS = new Set([
  "host",
  "hostaddr",
  "port",
  "dbname",
  "database",
  "service",
  "servicefile",
  "target_session_attrs",
  "load_balance_hosts",
  "replication"
]);
const ALLOWED_URI_PARAMETERS = new Set([
  "sslmode",
  "sslrootcert",
  "sslcert",
  "sslkey",
  "sslpassword",
  "sslcrl",
  "sslcrldir",
  "ssl_min_protocol_version",
  "ssl_max_protocol_version",
  "sslsni",
  "gssencmode",
  "krbsrvname",
  "gsslib",
  "channel_binding",
  "application_name",
  "fallback_application_name",
  "connect_timeout",
  "keepalives",
  "keepalives_idle",
  "keepalives_interval",
  "keepalives_count",
  "client_encoding"
]);

function normalizeFingerprint(value) {
  if (!value || typeof value !== "object" ||
      typeof value.host !== "string" || !value.host.trim() ||
      typeof value.database !== "string" || !value.database.trim()) {
    throw new TypeError("Database target fingerprints require host and database");
  }
  const host = value.host.trim().toLowerCase();
  const port = value.port === undefined || value.port === null ? 5432 : Number(value.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new TypeError("Database target fingerprint port is invalid");
  }
  return Object.freeze({ host, port, database: value.database.trim() });
}

function validateUriParameters(parsed) {
  const seen = new Set();
  for (const parameter of parsed.searchParams.keys()) {
    const normalized = parameter.toLowerCase();
    if (TARGET_OVERRIDE_PARAMETERS.has(normalized)) {
      throw new Error("MIGRATION_DATABASE_URL_TARGET_OVERRIDE_REJECTED");
    }
    if (!ALLOWED_URI_PARAMETERS.has(normalized)) {
      throw new Error("MIGRATION_DATABASE_URL_QUERY_PARAMETER_NOT_ALLOWED");
    }
    if (seen.has(normalized)) {
      throw new Error("MIGRATION_DATABASE_URL_QUERY_PARAMETER_DUPLICATE");
    }
    seen.add(normalized);
  }
}

function parseDatabaseIdentity(databaseUrl) {
  if (typeof databaseUrl !== "string" || databaseUrl.length === 0) {
    throw new Error("MIGRATION_DATABASE_URL_REQUIRED");
  }

  let parsed;
  try {
    parsed = new URL(databaseUrl);
  } catch {
    throw new Error("MIGRATION_DATABASE_URL_INVALID");
  }

  if (!["postgres:", "postgresql:"].includes(parsed.protocol) ||
      !parsed.hostname || !parsed.pathname || parsed.pathname === "/" ||
      parsed.hash) {
    throw new Error("MIGRATION_DATABASE_URL_INVALID");
  }

  // PostgreSQL URI query parameters can override the authority/path fields
  // used for the allowlist comparison. Accept only known connection options
  // that cannot redirect the target or override URL credentials.
  validateUriParameters(parsed);

  // A hostname/database allowlist is not sufficient if the connection can
  // silently disable TLS or skip peer-name verification. Require the strongest
  // libpq mode in the URL; the eventual connected-peer identity check remains
  // a separate mandatory control before any lock or DDL.
  if (parsed.searchParams.get("sslmode") !== "verify-full") {
    throw new Error("MIGRATION_DATABASE_TLS_VERIFY_FULL_REQUIRED");
  }

  let database;
  try {
    database = decodeURIComponent(parsed.pathname.slice(1));
  } catch {
    throw new Error("MIGRATION_DATABASE_URL_INVALID");
  }
  if (!database || database.includes("/") || database.includes("\0")) {
    throw new Error("MIGRATION_DATABASE_URL_INVALID");
  }

  const port = parsed.port ? Number(parsed.port) : 5432;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("MIGRATION_DATABASE_URL_INVALID");
  }

  return Object.freeze({
    host: parsed.hostname.toLowerCase(),
    port,
    database
  });
}

function sameIdentity(left, right) {
  return left.host === right.host &&
    left.port === right.port &&
    left.database === right.database;
}

function validateStagingTarget(options) {
  const {
    databaseUrl,
    environment,
    confirmation,
    stagingAllowlist,
    productionTargets
  } = options || {};

  if (environment !== REQUIRED_ENVIRONMENT) {
    throw new Error("MIGRATION_ENVIRONMENT_NOT_STAGING");
  }
  if (confirmation !== REQUIRED_CONFIRMATION) {
    throw new Error("MIGRATION_STAGING_CONFIRMATION_REQUIRED");
  }
  if (!Array.isArray(stagingAllowlist) || stagingAllowlist.length === 0 ||
      !Array.isArray(productionTargets) || productionTargets.length === 0) {
    throw new Error("MIGRATION_TARGET_POLICY_NOT_CONFIGURED");
  }

  const identity = parseDatabaseIdentity(databaseUrl);
  const staging = stagingAllowlist.map(normalizeFingerprint);
  const production = productionTargets.map(normalizeFingerprint);

  if (production.some(target => sameIdentity(identity, target))) {
    throw new Error("MIGRATION_PRODUCTION_TARGET_REJECTED");
  }
  if (!staging.some(target => sameIdentity(identity, target))) {
    throw new Error("MIGRATION_TARGET_NOT_ALLOWLISTED");
  }

  return Object.freeze({
    host: identity.host,
    port: identity.port,
    database: identity.database
  });
}

module.exports = Object.freeze({
  parseDatabaseIdentity,
  validateStagingTarget
});
