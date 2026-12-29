"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const {
  MAX_PROOF_BYTES,
  createLocalProofStorage,
  createProofStorageRouter
} = require("../proof-storage");

test("local get rejects oversized files using stat before reading contents", async () => {
  const uploadDir = await fs.mkdtemp(path.join(os.tmpdir(), "mmgs-proof-size-"));
  const reference = "a".repeat(48) + ".jpg";
  try {
    await fs.writeFile(path.join(uploadDir, reference), Buffer.alloc(MAX_PROOF_BYTES + 1));
    const storage = createLocalProofStorage({ uploadDir });
    await assert.rejects(storage.get(reference), { code: "INVALID_STORED_SIZE" });
  } finally {
    await fs.rm(uploadDir, { recursive: true, force: true });
  }
});

test("proof storage router sends new writes to its configured backend", async () => {
  const calls = [];
  const local = {
    async put(payload) { calls.push(["local", payload]); return { reference: "local-ref" }; },
    async get() {}, async head() {}, async delete() {}
  };
  const s3 = {
    async put(payload) { calls.push(["s3", payload]); return { reference: "s3-ref" }; },
    async get() {}, async head() {}, async delete() {}
  };
  const payload = { body: Buffer.from("proof") };

  const localRouter = createProofStorageRouter({ local, s3, writeDriver: "local" });
  const s3Router = createProofStorageRouter({ local, s3, writeDriver: "s3" });
  assert.deepEqual(await localRouter.put(payload), { reference: "local-ref" });
  assert.deepEqual(await s3Router.put(payload), { reference: "s3-ref" });
  assert.deepEqual(calls.map(([driver]) => driver), ["local", "s3"]);
});

test("proof storage router refuses S3 writes when S3 backend is absent", () => {
  const local = { async put() {} };
  assert.throws(
    () => createProofStorageRouter({ local, writeDriver: "s3" }),
    { code: "STORAGE_NOT_CONFIGURED" }
  );
});
