"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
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
