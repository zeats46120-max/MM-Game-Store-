"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { parseDatabaseIdentity, validateStagingTarget } = require("../src/db/migrations/target-guard");

const staging = Object.freeze([
  Object.freeze({ host: "staging-db.example.internal", port: 5432, database: "mmgs_staging" })
]);
const production = Object.freeze([
  Object.freeze({ host: "prod-db.example.internal", port: 5432, database: "mmgs_prod" })
]);
const confirmation = "I_UNDERSTAND_STAGING_ONLY";

test("target parser returns only non-secret PostgreSQL identity", () => {
  assert.deepEqual(
    parseDatabaseIdentity("postgresql://user:secret@STAGING-DB.example.internal:5432/mmgs_staging?sslmode=verify-full"),
    { host: "staging-db.example.internal", port: 5432, database: "mmgs_staging" }
  );
});

test("target parser rejects URI query parameters that can override the allowlisted destination", () => {
  const overrides = [
    "host=prod-db.example.internal",
    "HOST=prod-db.example.internal",
    "hostaddr=192.0.2.10",
    "port=6432",
    "dbname=mmgs_prod",
    "database=mmgs_prod",
    "service=production",
    "servicefile=%2Ftmp%2Fpg_service.conf",
    "target_session_attrs=read-write",
    "load_balance_hosts=random",
    "replication=database"
  ];
  for (const parameter of overrides) {
    assert.throws(
      () => parseDatabaseIdentity(
        "postgres://u:p@staging-db.example.internal:5432/mmgs_staging?" + parameter
      ),
      /MIGRATION_DATABASE_URL_TARGET_OVERRIDE_REJECTED/,
      parameter
    );
  }
});

test("target parser rejects unknown and credential-override query parameters", () => {
  for (const parameter of [
    "user=postgres",
    "password=secret",
    "passfile=%2Ftmp%2Fpgpass",
    "options=-csearch_path%3Dpublic",
    "unknown_option=value",
    "sslrootcert=%2Ftmp%2Funtrusted-ca.pem",
    "sslcert=%2Ftmp%2Fclient.crt",
    "sslkey=%2Ftmp%2Fclient.key",
    "sslpassword=secret",
    "sslcrl=%2Ftmp%2Frevoked.crl",
    "sslcrldir=%2Ftmp%2Fcrls",
    "ssl_min_protocol_version=TLSv1.2",
    "ssl_max_protocol_version=TLSv1.3",
    "sslsni=0",
    "gssencmode=prefer",
    "krbsrvname=postgres",
    "gsslib=gssapi"
  ]) {
    assert.throws(
      () => parseDatabaseIdentity(
        "postgres://u:p@staging-db.example.internal/mmgs_staging?" + parameter
      ),
      /MIGRATION_DATABASE_URL_QUERY_PARAMETER_NOT_ALLOWED/,
      parameter
    );
  }
});

test("target parser rejects duplicate query parameters to avoid parser ambiguity", () => {
  assert.throws(
    () => parseDatabaseIdentity(
      "postgres://u:p@staging-db.example.internal/mmgs_staging?sslmode=require&sslmode=disable"
    ),
    /MIGRATION_DATABASE_URL_QUERY_PARAMETER_DUPLICATE/
  );
});

test("staging guard accepts only exact allowlisted host, port, and database with both confirmations", () => {
  const identity = validateStagingTarget({
    databaseUrl: "postgres://operator:secret@staging-db.example.internal:5432/mmgs_staging?sslmode=verify-full",
    environment: "staging",
    confirmation,
    stagingAllowlist: staging,
    productionTargets: production
  });
  assert.deepEqual(identity, {
    host: "staging-db.example.internal",
    port: 5432,
    database: "mmgs_staging"
  });
  assert.equal(JSON.stringify(identity).includes("secret"), false);
});

test("target guard rejects missing configuration, wrong environment, or missing confirmation", () => {
  assert.throws(() => validateStagingTarget({
    databaseUrl: "postgres://u:p@staging-db.example.internal/mmgs_staging?sslmode=verify-full",
    environment: "staging",
    confirmation,
    stagingAllowlist: [],
    productionTargets: production
  }), /MIGRATION_TARGET_POLICY_NOT_CONFIGURED/);
  assert.throws(() => validateStagingTarget({
    databaseUrl: "postgres://u:p@staging-db.example.internal/mmgs_staging?sslmode=verify-full",
    environment: "production",
    confirmation,
    stagingAllowlist: staging,
    productionTargets: production
  }), /MIGRATION_ENVIRONMENT_NOT_STAGING/);
  assert.throws(() => validateStagingTarget({
    databaseUrl: "postgres://u:p@staging-db.example.internal/mmgs_staging?sslmode=verify-full",
    environment: "staging",
    confirmation: "yes",
    stagingAllowlist: staging,
    productionTargets: production
  }), /MIGRATION_STAGING_CONFIRMATION_REQUIRED/);
});

test("target guard rejects production even if accidentally included in staging allowlist", () => {
  assert.throws(() => validateStagingTarget({
    databaseUrl: "postgres://u:p@prod-db.example.internal/mmgs_prod?sslmode=verify-full",
    environment: "staging",
    confirmation,
    stagingAllowlist: [
      ...staging,
      { host: "prod-db.example.internal", port: 5432, database: "mmgs_prod" }
    ],
    productionTargets: production
  }), /MIGRATION_PRODUCTION_TARGET_REJECTED/);
});

test("target guard rejects any non-allowlisted database, protocol, and malformed URL", () => {
  for (const databaseUrl of [
    "postgres://u:p@staging-db.example.internal:5432/another_db?sslmode=verify-full",
    "postgres://u:p@other.example.internal:5432/mmgs_staging?sslmode=verify-full",
    "https://staging-db.example.internal/mmgs_staging",
    "not-a-url",
    "postgres://u:p@staging-db.example.internal/"
  ]) {
    assert.throws(() => validateStagingTarget({
      databaseUrl,
      environment: "staging",
      confirmation,
      stagingAllowlist: staging,
      productionTargets: production
    }));
  }
});

test("target guard does not accept an implicit DATABASE_URL fallback", () => {
  assert.throws(() => validateStagingTarget({
    environment: "staging",
    confirmation,
    stagingAllowlist: staging,
    productionTargets: production
  }), /MIGRATION_DATABASE_URL_REQUIRED/);
});


test("target parser rejects percent-encoded destination override names", () => {
  for (const parameter of [
    "%68ost=prod-db.example.internal",
    "host%61ddr=192.0.2.10",
    "%64bname=mmgs_prod",
    "service%66ile=%2Ftmp%2Fpg_service.conf"
  ]) {
    assert.throws(
      () => parseDatabaseIdentity(
        "postgres://u:p@staging-db.example.internal/mmgs_staging?" + parameter
      ),
      /MIGRATION_DATABASE_URL_TARGET_OVERRIDE_REJECTED/,
      parameter
    );
  }
});

test("target parser rejects percent-encoded database separators and malformed escapes", () => {
  for (const pathname of ["/mmgs%2Fprod", "/mmgs%00prod", "/mmgs%ZZ"]) {
    assert.throws(
      () => parseDatabaseIdentity(
        "postgres://u:p@staging-db.example.internal" + pathname + "?sslmode=verify-full"
      ),
      /MIGRATION_DATABASE_URL_INVALID/
    );
  }
});

test("target parser rejects invalid explicit ports before allowlist comparison", () => {
  for (const port of [":0", ":65536", ":-1", ":abc"]) {
    assert.throws(
      () => parseDatabaseIdentity(
        "postgres://u:p@staging-db.example.internal" + port + "/mmgs_staging?sslmode=verify-full"
      ),
      /MIGRATION_DATABASE_URL_INVALID/
    );
  }
});

test("target parser requires PostgreSQL verify-full TLS and rejects weaker or missing modes", () => {
  for (const query of ["", "?sslmode=disable", "?sslmode=allow", "?sslmode=prefer", "?sslmode=require", "?sslmode=verify-ca"]) {
    assert.throws(
      () => parseDatabaseIdentity(
        "postgres://u:p@staging-db.example.internal/mmgs_staging" + query
      ),
      /MIGRATION_DATABASE_TLS_VERIFY_FULL_REQUIRED/,
      query || "missing sslmode"
    );
  }
  assert.deepEqual(
    parseDatabaseIdentity(
      "postgres://u:p@staging-db.example.internal/mmgs_staging?%73slmode=verify-full"
    ),
    { host: "staging-db.example.internal", port: 5432, database: "mmgs_staging" }
  );
  assert.deepEqual(
    parseDatabaseIdentity(
      "postgres://u:p@staging-db.example.internal/mmgs_staging?sslmode=verify-full"
    ),
    { host: "staging-db.example.internal", port: 5432, database: "mmgs_staging" }
  );
});

test("TLS mode rejects case-variant keys and non-exact values while accepting decoded equivalent keys", () => {
  for (const query of [
    "SSLMODE=verify-full",
    "sslmode=VERIFY-FULL",
    "sslmode=verify-full%20",
    "sslmode=verify-full%00"
  ]) {
    assert.throws(
      () => parseDatabaseIdentity(
        "postgres://u:p@staging-db.example.internal/mmgs_staging?" + query
      ),
      /MIGRATION_DATABASE_TLS_VERIFY_FULL_REQUIRED/,
      query
    );
  }
  assert.deepEqual(
    parseDatabaseIdentity(
      "postgres://u:p@staging-db.example.internal/mmgs_staging?sslmode=verify-full"
    ),
    { host: "staging-db.example.internal", port: 5432, database: "mmgs_staging" }
  );
});

test("encoded aliases cannot create duplicate or ambiguous TLS mode parameters", () => {
  for (const query of [
    "sslmode=verify-full&%73slmode=verify-full",
    "sslmode=verify-full&SSLMODE=verify-full",
    "%73slmode=verify-full&SSLMODE=verify-full"
  ]) {
    assert.throws(
      () => parseDatabaseIdentity(
        "postgres://u:p@staging-db.example.internal/mmgs_staging?" + query
      ),
      /MIGRATION_DATABASE_URL_QUERY_PARAMETER_DUPLICATE/,
      query
    );
  }
});

test("target parser accepts known TLS metadata but rejects case-variant duplicate options", () => {
  assert.deepEqual(
    parseDatabaseIdentity(
      "postgres://u:p@staging-db.example.internal/mmgs_staging?sslmode=verify-full&application_name=mmgs-migrate"
    ),
    { host: "staging-db.example.internal", port: 5432, database: "mmgs_staging" }
  );
  assert.throws(
    () => parseDatabaseIdentity(
      "postgres://u:p@staging-db.example.internal/mmgs_staging?sslmode=require&SSLMode=disable"
    ),
    /MIGRATION_DATABASE_URL_QUERY_PARAMETER_DUPLICATE/
  );
});
