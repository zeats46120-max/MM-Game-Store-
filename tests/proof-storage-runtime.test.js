"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createProofStorageRuntime } = require("../proof-storage-runtime");

test("proof storage runtime defaults to local without loading the S3 SDK", () => {
  const runtime = createProofStorageRuntime({
    uploadDir: path.join(os.tmpdir(), "mmgs-proof-runtime"),
    env: {}
  });
  assert.equal(runtime.driver, "local");
  assert.equal(runtime.storage.driver, "local");
  assert.doesNotThrow(() => runtime.close());
});

test("production proof storage requires an explicit durable backend", () => {
  for (const env of [
    { NODE_ENV: "production" },
    { NODE_ENV: "production", PROOF_STORAGE_DRIVER: "local" }
  ]) {
    assert.throws(
      () => createProofStorageRuntime({ uploadDir: os.tmpdir(), env }),
      error => error.code === "PROOF_STORAGE_CONFIG_INVALID"
    );
  }
});

test("proof storage runtime rejects unknown drivers", () => {
  assert.throws(
    () => createProofStorageRuntime({
      uploadDir: os.tmpdir(),
      env: { PROOF_STORAGE_DRIVER: "public-url" }
    }),
    error => error.code === "PROOF_STORAGE_CONFIG_INVALID"
  );
});

test("explicit S3 mode fails closed when required credentials are absent", () => {
  assert.throws(
    () => createProofStorageRuntime({
      uploadDir: os.tmpdir(),
      env: { PROOF_STORAGE_DRIVER: "s3" }
    }),
    error => error.code === "PROOF_STORAGE_CONFIG_INVALID"
  );
});

test("explicit S3 mode rejects non-HTTPS endpoints before SDK construction", () => {
  assert.throws(
    () => createProofStorageRuntime({
      uploadDir: os.tmpdir(),
      env: {
        PROOF_STORAGE_DRIVER: "s3",
        PROOF_S3_ENDPOINT: "http://r2.example.invalid",
        PROOF_S3_REGION: "auto",
        PROOF_S3_BUCKET: "private-proofs",
        PROOF_S3_ACCESS_KEY_ID: "test-key",
        PROOF_S3_SECRET_ACCESS_KEY: "test-secret"
      }
    }),
    error => error.code === "PROOF_STORAGE_CONFIG_INVALID"
  );
});

test("explicit S3 mode rejects endpoint paths, credentials, query strings, and fragments", () => {
  const base = {
    PROOF_STORAGE_DRIVER: "s3",
    PROOF_S3_REGION: "auto",
    PROOF_S3_BUCKET: "private-proofs",
    PROOF_S3_ACCESS_KEY_ID: "test-key",
    PROOF_S3_SECRET_ACCESS_KEY: "test-secret"
  };
  for (const endpoint of [
    "https://user:pass@r2.example.invalid",
    "https://r2.example.invalid/base-path",
    "https://r2.example.invalid?redirect=1",
    "https://r2.example.invalid#fragment"
  ]) {
    assert.throws(
      () => createProofStorageRuntime({
        uploadDir: os.tmpdir(),
        env: { ...base, PROOF_S3_ENDPOINT: endpoint }
      }),
      error => error.code === "PROOF_STORAGE_CONFIG_INVALID"
    );
  }
});


test("explicit R2 mode validates Cloudflare endpoint and configuration without network access", () => {
  const runtime = createProofStorageRuntime({
    uploadDir: path.join(os.tmpdir(), "mmgs-proof-r2-runtime"),
    env: {
      PROOF_STORAGE_DRIVER: "r2",
      PROOF_R2_ENDPOINT: "https://0123456789abcdef.r2.cloudflarestorage.com",
      PROOF_R2_BUCKET: "private-proofs",
      PROOF_R2_ACCESS_KEY_ID: "synthetic-test-key",
      PROOF_R2_SECRET_ACCESS_KEY: "synthetic-test-secret"
    }
  });
  assert.equal(runtime.driver, "r2");
  assert.equal(typeof runtime.storage.put, "function");
  assert.doesNotThrow(() => runtime.close());
});

test("R2 mode rejects missing credentials and non-Cloudflare endpoints without revealing config", () => {
  assert.throws(
    () => createProofStorageRuntime({ uploadDir: os.tmpdir(), env: { PROOF_STORAGE_DRIVER: "r2" } }),
    error => error.code === "PROOF_STORAGE_CONFIG_INVALID" && !error.message.includes("synthetic")
  );
  assert.throws(
    () => createProofStorageRuntime({
      uploadDir: os.tmpdir(),
      env: {
        PROOF_STORAGE_DRIVER: "r2",
        PROOF_R2_ENDPOINT: "https://storage.example.invalid",
        PROOF_R2_BUCKET: "private-proofs",
        PROOF_R2_ACCESS_KEY_ID: "synthetic-test-key",
        PROOF_R2_SECRET_ACCESS_KEY: "synthetic-test-secret"
      }
    }),
    error => error.code === "PROOF_STORAGE_CONFIG_INVALID" && !error.message.includes("synthetic")
  );
});


test("storage example, migration, and documentation are readable UTF-8 source files", () => {
  const project = path.join(__dirname, "..");
  function readUtf8(file) {
    const bytes = fs.readFileSync(path.join(project, file));
    const text = bytes.toString("utf8");
    assert.deepEqual(Buffer.from(text, "utf8"), bytes, `${file} must round-trip as UTF-8`);
    assert.doesNotMatch(text, /^[A-Za-z0-9+/]{80,}={0,2}$/m, `${file} must not contain Base64-encoded whole-file text`);
    return text;
  }

  const migration = readUtf8("migrations/0004_wallet_transaction_reference_unique.sql");
  assert.match(migration, /^-- Enforce idempotency/m);
  assert.match(migration, /^DROP INDEX IF EXISTS wallet_transactions_type_ref_unique;$/m);
  assert.match(migration, /^CREATE UNIQUE INDEX IF NOT EXISTS wallet_referral_reference_unique$/m);

  const envExample = readUtf8(".env.example");
  const entries = envExample.split(/\r?\n/).filter(line => line.trim() && !line.trim().startsWith("#"));
  assert.ok(entries.length > 0);
  assert.ok(entries.every(line => /^[A-Z][A-Z0-9_]*=.*$/.test(line)), "example environment entries must be readable KEY=VALUE lines");
  assert.ok(entries.includes("PROOF_STORAGE_DRIVER=local"));

  const docs = readUtf8("docs/proof-storage-configuration.md");
  assert.match(docs, /^# Proof storage configuration/m);
  assert.match(docs, /^## Cloudflare R2/m);
});
