"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
  ListObjectsV2Command
} = require("@aws-sdk/client-s3");
const {
  MAX_PROOF_BYTES,
  createS3ProofStorage,
  createS3ProofStorageFromEnv,
  validateProofKey
} = require("../proof-storage/s3");

const key = "proofs/v1/" + "a".repeat(48) + ".jpg";

function fakeClient(handler) {
  const calls = [];
  return {
    calls,
    async send(command) {
      calls.push(command);
      return handler(command);
    },
    destroy() {}
  };
}

test("proof object keys accept only the server-generated versioned namespace", () => {
  assert.equal(validateProofKey(key), key);
  for (const invalid of [
    "../proofs/v1/" + "a".repeat(48) + ".jpg",
    "proofs/v2/" + "a".repeat(48) + ".jpg",
    "proofs/v1/" + "A".repeat(48) + ".jpg",
    "proofs/v1/" + "a".repeat(48) + ".svg",
    "https://bucket.example/" + key
  ]) {
    assert.throws(() => validateProofKey(invalid), { code: "PROOF_STORAGE_INVALID_KEY" });
  }
});

test("put sends a private object with validated MIME and bounded size", async () => {
  const client = fakeClient(() => ({}));
  const storage = createS3ProofStorage({ client, bucket: "mm-game-store-private-proofs" });
  const body = Buffer.from("jpeg");
  const result = await storage.put({
    key,
    body,
    contentType: "image/jpeg",
    contentLength: body.length
  });
  assert.deepEqual(result, { key });
  assert.ok(client.calls[0] instanceof PutObjectCommand);
  assert.equal(client.calls[0].input.Bucket, "mm-game-store-private-proofs");
  assert.equal(client.calls[0].input.Key, key);
  assert.equal(client.calls[0].input.ACL, undefined);
  assert.equal(client.calls[0].input.CacheControl, "private, no-store");
});

test("put rejects unsupported MIME, mismatched size, and oversized objects before network access", async () => {
  const client = fakeClient(() => ({}));
  const storage = createS3ProofStorage({ client, bucket: "mm-game-store-private-proofs" });
  await assert.rejects(storage.put({
    key, body: Buffer.from("x"), contentType: "image/png", contentLength: 1
  }), { code: "PROOF_STORAGE_INVALID_CONTENT_TYPE" });
  await assert.rejects(storage.put({
    key, body: Buffer.from("x"), contentType: "image/jpeg", contentLength: 2
  }), { code: "PROOF_STORAGE_INVALID_BODY" });
  await assert.rejects(storage.put({
    key, body: Buffer.alloc(MAX_PROOF_BYTES + 1), contentType: "image/jpeg",
    contentLength: MAX_PROOF_BYTES + 1
  }), { code: "PROOF_STORAGE_INVALID_SIZE" });
  assert.equal(client.calls.length, 0);
});

test("get returns the private object stream and trusted storage metadata", async () => {
  const body = Buffer.from("proof");
  const client = fakeClient(command => {
    assert.ok(command instanceof GetObjectCommand);
    return { Body: body, ContentType: "image/jpeg", ContentLength: body.length };
  });
  const storage = createS3ProofStorage({ client, bucket: "mm-game-store-private-proofs" });
  const result = await storage.get({ key });
  assert.equal(result.body, body);
  assert.equal(result.contentType, "image/jpeg");
  assert.equal(result.contentLength, body.length);
});

test("get and head translate provider not-found into a stable application error", async () => {
  const client = fakeClient(() => {
    const error = new Error("missing");
    error.name = "NoSuchKey";
    throw error;
  });
  const storage = createS3ProofStorage({ client, bucket: "mm-game-store-private-proofs" });
  await assert.rejects(storage.get({ key }), { code: "PROOF_OBJECT_NOT_FOUND" });
  await assert.rejects(storage.head({ key }), { code: "PROOF_OBJECT_NOT_FOUND" });
  assert.ok(client.calls[0] instanceof GetObjectCommand);
  assert.ok(client.calls[1] instanceof HeadObjectCommand);
});

test("head returns metadata without exposing a provider URL", async () => {
  const client = fakeClient(command => {
    assert.ok(command instanceof HeadObjectCommand);
    return {
      ContentType: "image/jpeg",
      ContentLength: 25,
      ETag: '"etag"',
      LastModified: new Date("2026-12-09T00:00:00.000Z")
    };
  });
  const storage = createS3ProofStorage({ client, bucket: "mm-game-store-private-proofs" });
  const result = await storage.head({ key });
  assert.deepEqual(result, {
    contentType: "image/jpeg",
    contentLength: 25,
    etag: '"etag"',
    lastModified: new Date("2026-12-09T00:00:00.000Z")
  });
  assert.equal("url" in result, false);
});

test("delete is idempotent for provider-confirmed missing objects", async () => {
  const client = fakeClient(command => {
    assert.ok(command instanceof DeleteObjectCommand);
    const error = new Error("missing");
    error.name = "NotFound";
    throw error;
  });
  const storage = createS3ProofStorage({ client, bucket: "mm-game-store-private-proofs" });
  assert.deepEqual(await storage.delete({ key }), { deleted: true });
});

test("delete propagates timeouts and provider failures so the durable outbox can retry", async () => {
  const client = fakeClient(() => {
    const error = new Error("timeout");
    error.name = "TimeoutError";
    throw error;
  });
  const storage = createS3ProofStorage({ client, bucket: "mm-game-store-private-proofs" });
  await assert.rejects(storage.delete({ key }), { name: "TimeoutError" });
});

test("environment factory requires HTTPS endpoint and complete credentials", () => {
  const base = {
    PROOF_S3_ENDPOINT: "https://account-id.r2.cloudflarestorage.com",
    PROOF_S3_REGION: "auto",
    PROOF_S3_BUCKET: "mm-game-store-private-proofs",
    PROOF_S3_ACCESS_KEY_ID: "test-access-key",
    PROOF_S3_SECRET_ACCESS_KEY: "test-secret-key"
  };
  const storage = createS3ProofStorageFromEnv(base);
  storage.close();
  assert.throws(() => createS3ProofStorageFromEnv({
    ...base, PROOF_S3_ENDPOINT: "http://account-id.r2.cloudflarestorage.com"
  }), /HTTPS origin/);
  assert.throws(() => createS3ProofStorageFromEnv({
    ...base, PROOF_S3_SECRET_ACCESS_KEY: ""
  }), /credentials are required/);
  assert.throws(() => createS3ProofStorageFromEnv({
    ...base, PROOF_S3_ENDPOINT: "https://user:pass@account-id.r2.cloudflarestorage.com"
  }), /HTTPS origin/);
});


test("list returns bounded proof-prefix pages without exposing bucket URLs", async () => {
  const client = fakeClient(command => {
    assert.ok(command instanceof ListObjectsV2Command);
    assert.equal(command.input.Bucket, "mm-game-store-private-proofs");
    assert.equal(command.input.Prefix, "proofs/v1/");
    assert.equal(command.input.MaxKeys, 2);
    assert.equal(command.input.ContinuationToken, "cursor-1");
    return {
      Contents: [
        { Key: key, Size: 25, LastModified: new Date("2026-12-10T00:00:00Z") }
      ],
      IsTruncated: true,
      NextContinuationToken: "cursor-2"
    };
  });
  const storage = createS3ProofStorage({ client, bucket: "mm-game-store-private-proofs" });
  const result = await storage.list({ continuationToken: "cursor-1", maxKeys: 2 });
  assert.deepEqual(result, {
    objects: [{ key, size: 25, lastModified: new Date("2026-12-10T00:00:00Z") }],
    isTruncated: true,
    nextContinuationToken: "cursor-2"
  });
  assert.equal("url" in result.objects[0], false);
  await assert.rejects(storage.list({ maxKeys: 1001 }), /page size/);
});

test("list rejects missing truncation metadata and malformed object collections", async () => {
  for (const response of [
    { Contents: [] },
    { Contents: "not-an-array", IsTruncated: false },
    { Contents: [], IsTruncated: "false" }
  ]) {
    const storage = createS3ProofStorage({
      client: fakeClient(() => response),
      bucket: "mm-game-store-private-proofs"
    });
    await assert.rejects(storage.list(), { code: "PROOF_STORAGE_LIST_RESPONSE_INVALID" });
  }
});

test("list rejects truncated pages without a valid next token and completed pages with a token", async () => {
  for (const response of [
    { Contents: [], IsTruncated: true },
    { Contents: [], IsTruncated: true, NextContinuationToken: "" },
    { Contents: [], IsTruncated: false, NextContinuationToken: "unexpected" }
  ]) {
    const storage = createS3ProofStorage({
      client: fakeClient(() => response),
      bucket: "mm-game-store-private-proofs"
    });
    await assert.rejects(storage.list(), { code: "PROOF_STORAGE_LIST_TOKEN_INVALID" });
  }
});
