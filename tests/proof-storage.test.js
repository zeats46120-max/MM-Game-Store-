"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const {
  parseProofReference,
  detectProofType,
  createLocalProofStorage,
  createS3ProofStorage,
  createProofStorageRouter
} = require("../proof-storage");

const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0x00]);
const png = Buffer.from([137,80,78,71,13,10,26,10,0]);
const webp = Buffer.from("RIFFxxxxWEBP", "ascii");

test("proof references accept only strict legacy filenames and versioned object keys", () => {
  assert.deepEqual(parseProofReference("a".repeat(48) + ".jpg"), {
    driver: "local", key: "a".repeat(48) + ".jpg"
  });
  assert.deepEqual(parseProofReference("s3:v1:proofs/v1/" + "b".repeat(48) + ".webp"), {
    driver: "s3", key: "proofs/v1/" + "b".repeat(48) + ".webp"
  });
  for (const value of ["../x.jpg", "/x.jpg", "folder/x.jpg", "s3:https://x", "s3:v1:../x.jpg",
    "s3:v1:proofs/v1/" + "c".repeat(48) + ".gif", "a".repeat(48) + ".jpg\\x", "a".repeat(48) + ".jpg\0"]) {
    assert.throws(() => parseProofReference(value), { code: "UNSAFE_REFERENCE" });
  }
});

test("legacy local references accept safe historical Multer basename variants", async () => {
  const uploadDir = await fs.mkdtemp(path.join(os.tmpdir(), "mmgs-proof-legacy-variants-"));
  const legacyName = "f".repeat(32) + ".jpeg";
  try {
    await fs.writeFile(path.join(uploadDir, legacyName), jpeg, { mode: 0o600 });
    const storage = createLocalProofStorage({ uploadDir });
    assert.deepEqual(parseProofReference(legacyName), { driver: "local", key: legacyName });
    assert.deepEqual(await storage.head(legacyName), {
      exists: true, contentLength: jpeg.length, contentType: "image/jpeg"
    });
    const proof = await storage.get(legacyName);
    assert.equal(proof.contentType, "image/jpeg");
    const chunks = [];
    for await (const chunk of proof.body) chunks.push(chunk);
    assert.deepEqual(Buffer.concat(chunks), jpeg);
    await storage.deleteReference(legacyName);
    await assert.rejects(fs.access(path.join(uploadDir, legacyName)));
  } finally {
    await fs.rm(uploadDir, { recursive: true, force: true });
  }
});

test("signature detection recognizes only JPEG, PNG, and WebP headers", () => {
  assert.equal(detectProofType(jpeg), "image/jpeg");
  assert.equal(detectProofType(png), "image/png");
  assert.equal(detectProofType(webp), "image/webp");
  assert.equal(detectProofType(Buffer.from("not an image")), null);
});

test("local proof storage writes private opaque files and supports get, head, and idempotent delete", async () => {
  const uploadDir = await fs.mkdtemp(path.join(os.tmpdir(), "mmgs-proof-storage-"));
  try {
    const storage = createLocalProofStorage({ uploadDir });
    const saved = await storage.put({
      body: jpeg, contentType: "image/jpeg", contentLength: jpeg.length
    });
    assert.match(saved.reference, /^[a-f0-9]{48}\.jpg$/);
    assert.equal((await fs.stat(path.join(uploadDir, saved.reference))).mode & 0o777, 0o600);
    assert.deepEqual(await storage.head(saved.reference), { exists: true, contentLength: jpeg.length, contentType: "image/jpeg" });
    const result = await storage.get(saved.reference);
    assert.equal(result.contentType, "image/jpeg");
    const chunks = [];
    for await (const chunk of result.body) chunks.push(chunk);
    assert.deepEqual(Buffer.concat(chunks), jpeg);
    assert.deepEqual(await storage.delete(saved.reference), { deleted: true });
    assert.deepEqual(await storage.delete(saved.reference), { deleted: true });
    assert.deepEqual(await storage.head(saved.reference), { exists: false });
  } finally {
    await fs.rm(uploadDir, { recursive: true, force: true });
  }
});

test("local proof head reports corrupt but present files as existing without reading the whole file", async () => {
  const uploadDir = await fs.mkdtemp(path.join(os.tmpdir(), "mmgs-proof-head-"));
  const corruptName = "e".repeat(48) + ".jpg";
  try {
    await fs.writeFile(path.join(uploadDir, corruptName), Buffer.from("not-an-image"), { mode: 0o600 });
    const storage = createLocalProofStorage({ uploadDir });
    assert.deepEqual(await storage.head(corruptName), {
      exists: true, contentLength: 12, contentType: null
    });
  } finally {
    await fs.rm(uploadDir, { recursive: true, force: true });
  }
});

test("legacy extensionless Multer proof filenames remain readable and deletable", async () => {
  const uploadDir = await fs.mkdtemp(path.join(os.tmpdir(), "mmgs-proof-legacy-"));
  const legacyName = "f".repeat(48);
  try {
    await fs.writeFile(path.join(uploadDir, legacyName), jpeg, { mode: 0o600 });
    const storage = createLocalProofStorage({ uploadDir });
    assert.deepEqual(parseProofReference(legacyName), { driver: "local", key: legacyName });
    const head = await storage.head(legacyName);
    assert.equal(head.exists, true);
    assert.equal(head.contentType, "image/jpeg");
    const proof = await storage.get(legacyName);
    assert.equal(proof.contentType, "image/jpeg");
    const chunks = [];
    for await (const chunk of proof.body) chunks.push(chunk);
    assert.deepEqual(Buffer.concat(chunks), jpeg);
    await storage.deleteReference(legacyName);
    await assert.rejects(fs.access(path.join(uploadDir, legacyName)));
  } finally {
    await fs.rm(uploadDir, { recursive: true, force: true });
  }
});

test("local proof storage rejects mismatched signatures, spoofed sizes, and unsafe references", async () => {
  const uploadDir = await fs.mkdtemp(path.join(os.tmpdir(), "mmgs-proof-storage-"));
  try {
    const storage = createLocalProofStorage({ uploadDir });
    await assert.rejects(storage.put({
      body: jpeg, contentType: "image/png", contentLength: jpeg.length
    }), { code: "INVALID_SIGNATURE" });
    await assert.rejects(storage.put({
      body: jpeg, contentType: "image/jpeg", contentLength: jpeg.length + 1
    }), { code: "INVALID_CONTENT_LENGTH" });
    await assert.rejects(storage.get("../outside.jpg"), { code: "UNSAFE_REFERENCE" });
  } finally {
    await fs.rm(uploadDir, { recursive: true, force: true });
  }
});

test("S3 proof storage sends private object commands and keeps only opaque versioned references", async () => {
  const sent = [];
  class PutObjectCommand { constructor(input) { this.input = input; } }
  class GetObjectCommand { constructor(input) { this.input = input; } }
  class HeadObjectCommand { constructor(input) { this.input = input; } }
  class DeleteObjectCommand { constructor(input) { this.input = input; } }
  const commands = { PutObjectCommand, GetObjectCommand, HeadObjectCommand, DeleteObjectCommand };
  const client = {
    async send(command) {
      sent.push(command);
      if (command instanceof GetObjectCommand) return { Body: jpeg, ContentType: "image/jpeg", ContentLength: jpeg.length };
      if (command instanceof HeadObjectCommand) return { ContentLength: jpeg.length, ContentType: "image/jpeg" };
      return {};
    }
  };
  const storage = createS3ProofStorage({
    client, commands, bucket: "private-proof-test",
    randomBytes: () => Buffer.alloc(24, 0xab)
  });
  const saved = await storage.put({ body: jpeg, contentType: "image/jpeg", contentLength: jpeg.length });
  assert.equal(saved.reference, "s3:v1:proofs/v1/" + "ab".repeat(24) + ".jpg");
  assert.equal(sent[0].input.Bucket, "private-proof-test");
  assert.equal(sent[0].input.ACL, undefined);
  assert.equal((await storage.get(saved.reference)).contentType, "image/jpeg");
  assert.deepEqual(await storage.head(saved.reference), { exists: true, contentLength: jpeg.length, contentType: "image/jpeg" });
  await storage.delete(saved.reference);
  assert.equal(sent[3].input.Key, saved.key);
  await assert.rejects(storage.get("s3:v1:../bad.jpg"), { code: "UNSAFE_REFERENCE" });
});

test("storage router dispatches legacy and object references without exposing provider URLs", async () => {
  const calls = [];
  const local = { async delete(ref) { calls.push(["local", ref]); } };
  const s3 = { async delete(ref) { calls.push(["s3", ref]); } };
  const storage = createProofStorageRouter({ local, s3 });
  const localRef = "d".repeat(48) + ".png";
  const objectRef = "s3:v1:proofs/v1/" + "e".repeat(48) + ".jpg";
  await storage.deleteReference(localRef);
  await storage.deleteReference(objectRef);
  assert.deepEqual(calls, [["local", localRef], ["s3", objectRef]]);
});


test("S3 proof downloads reject oversized, truncated, and signature-mismatched objects", async () => {
  class PutObjectCommand { constructor(input) { this.input = input; } }
  class GetObjectCommand { constructor(input) { this.input = input; } }
  class HeadObjectCommand { constructor(input) { this.input = input; } }
  class DeleteObjectCommand { constructor(input) { this.input = input; } }
  const commands = { PutObjectCommand, GetObjectCommand, HeadObjectCommand, DeleteObjectCommand };
  const reference = "s3:v1:proofs/v1/" + "f".repeat(48) + ".jpg";

  async function makeStorage(result) {
    return createS3ProofStorage({
      client: { async send() { return result; } },
      commands,
      bucket: "private-proof-test"
    });
  }

  const oversized = await makeStorage({
    Body: jpeg, ContentType: "image/jpeg", ContentLength: 5 * 1024 * 1024 + 1
  });
  await assert.rejects(oversized.get(reference), { code: "INVALID_STORED_SIZE" });

  const truncated = await makeStorage({
    Body: jpeg, ContentType: "image/jpeg", ContentLength: jpeg.length + 1
  });
  await assert.rejects(truncated.get(reference), { code: "INVALID_STORED_SIZE" });

  const spoofed = await makeStorage({
    Body: Buffer.from("not a jpeg"), ContentType: "image/jpeg", ContentLength: 10
  });
  await assert.rejects(spoofed.get(reference), { code: "INVALID_STORED_METADATA" });
});
