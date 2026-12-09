"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { createProofStorageRuntime } = require("../proof-storage/runtime");

test("local runtime preserves the legacy filename reference and moves the temp file", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mmgs-proof-runtime-"));
  try {
    const temp = path.join(dir, "multer-temp");
    const uploadDir = path.join(dir, "uploads");
    await fs.mkdir(uploadDir);
    await fs.writeFile(temp, "jpeg");
    const runtime = createProofStorageRuntime({ driver: "local", uploadDir });
    const stored = await runtime.storeUpload({
      file: { path: temp, filename: "a".repeat(48) },
      extension: "jpg"
    });
    assert.equal(stored.reference, "a".repeat(48) + ".jpg");
    assert.equal(stored.localPath, path.join(uploadDir, stored.reference));
    assert.equal(await fs.readFile(stored.localPath, "utf8"), "jpeg");
    const opened = await runtime.openReference({ reference: stored.reference });
    assert.equal(opened.driver, "local");
    assert.equal(opened.contentType, "image/jpeg");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("S3 runtime uploads a random versioned key and keeps the temporary file for caller cleanup", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mmgs-proof-runtime-"));
  try {
    const temp = path.join(dir, "multer-temp");
    await fs.writeFile(temp, Buffer.from("valid-signature-is-checked-by-route"));
    const calls = [];
    const storage = {
      async put(input) { calls.push(input); },
      async get() { return { body: Buffer.from("proof"), contentType: "image/png", contentLength: 5 }; },
      async delete() {}
    };
    const runtime = createProofStorageRuntime({ driver: "s3", uploadDir: dir, storage });
    const stored = await runtime.storeUpload({
      file: { path: temp, filename: "b".repeat(48) },
      extension: "png"
    });
    assert.match(stored.reference, /^s3:v1:proofs\/v1\/[a-f0-9]{48}\.png$/);
    assert.equal(stored.objectKey, stored.reference.slice("s3:v1:".length));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].contentType, "image/png");
    assert.equal(calls[0].contentLength, Buffer.byteLength("valid-signature-is-checked-by-route"));
    assert.equal(await fs.readFile(temp, "utf8"), "valid-signature-is-checked-by-route");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("S3 runtime opens only strict references and checks stored MIME metadata", async () => {
  const storage = {
    async put() {},
    async get({ key }) {
      assert.match(key, /^proofs\/v1\//);
      return { body: Buffer.from("proof"), contentType: "image/webp", contentLength: 5 };
    },
    async delete() {}
  };
  const runtime = createProofStorageRuntime({ driver: "s3", uploadDir: "/unused", storage });
  const opened = await runtime.openReference({
    reference: "s3:v1:proofs/v1/" + "c".repeat(48) + ".webp"
  });
  assert.equal(opened.driver, "s3");
  assert.equal(opened.contentType, "image/webp");
  await assert.rejects(runtime.openReference({
    reference: "s3:v2:proofs/v1/" + "c".repeat(48) + ".webp"
  }), { code: "UNSAFE_REFERENCE" });
  const badStorage = {
    ...storage,
    async get() {
      return { body: { destroy() {} }, contentType: "image/jpeg", contentLength: 5 };
    }
  };
  const badRuntime = createProofStorageRuntime({ driver: "s3", uploadDir: "/unused", storage: badStorage });
  await assert.rejects(badRuntime.openReference({
    reference: "s3:v1:proofs/v1/" + "d".repeat(48) + ".webp"
  }), { code: "PROOF_STORAGE_INVALID_METADATA" });
  const oversizedRuntime = createProofStorageRuntime({
    driver: "s3",
    uploadDir: "/unused",
    storage: {
      ...storage,
      async get() {
        return {
          body: { destroy() {} },
          contentType: "image/webp",
          contentLength: 5 * 1024 * 1024 + 1
        };
      }
    }
  });
  await assert.rejects(oversizedRuntime.openReference({
    reference: "s3:v1:proofs/v1/" + "e".repeat(48) + ".webp"
  }), { code: "PROOF_STORAGE_INVALID_METADATA" });
});

test("runtime rejects incomplete S3 providers, unsafe temporary names, and unsupported extensions", async () => {
  assert.throws(() => createProofStorageRuntime({
    driver: "s3", uploadDir: "/unused", storage: { put() {} }
  }), /implement put, get, and delete/);
  const runtime = createProofStorageRuntime({ driver: "local", uploadDir: "/unused" });
  await assert.rejects(runtime.storeUpload({
    file: { path: "/tmp/file", filename: "../unsafe" },
    extension: "jpg"
  }), /Multer-generated/);
  await assert.rejects(runtime.storeUpload({
    file: { path: "/tmp/file", filename: "e".repeat(48) },
    extension: "svg"
  }), { code: "PROOF_STORAGE_INVALID_CONTENT_TYPE" });
});

test("S3 runtime rejects missing or invalid object metadata before streaming", async () => {
  for (const metadata of [
    { contentType: null, contentLength: 5 },
    { contentType: "image/jpeg", contentLength: 5 },
    { contentType: "image/png", contentLength: null },
    { contentType: "image/png", contentLength: 0 }
  ]) {
    const runtime = createProofStorageRuntime({
      driver: "s3",
      uploadDir: "/unused",
      storage: {
        async put() {},
        async delete() {},
        async get() {
          return {
            body: { destroy() { this.destroyed = true; } },
            ...metadata
          };
        }
      }
    });
    await assert.rejects(runtime.openReference({
      reference: "s3:v1:proofs/v1/" + "f".repeat(48) + ".png"
    }), { code: "PROOF_STORAGE_INVALID_METADATA" });
  }
});
