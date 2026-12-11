"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const multer = require("multer");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { createDepositProofUploadHandler } = require("../proof-storage/deposit-upload");
const { detectProofImage } = require("../proof-storage/validation");

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]);

async function withUploadServer({ directory, pool, proofRuntime, proofStorage, enqueueOrphan }, run) {
  if (typeof pool.connect !== "function") {
    pool.connect = async () => ({
      query: (...args) => pool.query(...args),
      release() {}
    });
  }
  const app = express();
  const upload = multer({
    storage: multer.diskStorage({
      destination: (_request, _file, callback) => callback(null, directory),
      filename: (_request, _file, callback) => callback(null, "upload-" + Date.now() + "-" + Math.random().toString(16).slice(2))
    }),
    limits: { fileSize: 5 * 1024 * 1024 },
    fileFilter: (_request, file, callback) =>
      callback(null, ["image/jpeg", "image/png", "image/webp"].includes(file.mimetype))
  });
  app.use((request, _response, next) => {
    request.session = { customerId: 42 };
    next();
  });
  app.post("/api/customer/wallet/deposits", upload.single("proof"), createDepositProofUploadHandler({
    pool,
    proofRuntime,
    proofStorage,
    enqueueProofStorageOrphan: enqueueOrphan,
    detectProofImage,
    logger: { error() {} }
  }));
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  try {
    await run("http://127.0.0.1:" + server.address().port);
  } finally {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}

function form({ bytes = JPEG, amount = "5000", payment = "KBZPay", mime = "image/jpeg" } = {}) {
  const body = new FormData();
  body.set("amount", amount);
  body.set("payment", payment);
  body.set("proof", new Blob([bytes], { type: mime }), "proof.jpg");
  return body;
}

async function tempDirectory() {
  return fs.mkdtemp(path.join(os.tmpdir(), "mmgs-deposit-upload-http-"));
}

test("HTTP multipart deposit upload stores a validated S3 proof and inserts only its opaque reference", async () => {
  const directory = await tempDirectory();
  const calls = [];
  const pool = {
    async query(sql, values) {
      calls.push({ sql, values });
      if (sql.startsWith("INSERT INTO wallet_deposits")) {
        return { rowCount: 1, rows: [{ id: 901 }] };
      }
      return { rowCount: 1, rows: [] };
    }
  };
  const stored = [];
  const proofRuntime = {
    async storeUpload(input) {
      stored.push(input.extension);
      return {
        reference: "s3:v1:proofs/v1/" + "a".repeat(48) + ".jpg",
        objectKey: "proofs/v1/" + "a".repeat(48) + ".jpg"
      };
    }
  };
  try {
    await withUploadServer({
      directory, pool, proofRuntime,
      proofStorage: {
        async head() { return { contentType: "image/jpeg", contentLength: JPEG.length }; },
        async delete() { assert.fail("successful upload must not delete object"); }
      },
      enqueueOrphan: async () => assert.fail("successful upload must not queue orphan")
    }, async base => {
      const response = await fetch(base + "/api/customer/wallet/deposits", { method: "POST", body: form() });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { ok: true, depositId: 901 });
    });
    assert.deepEqual(stored, ["jpg"]);
    const depositInsert = calls.find(call => call.sql.startsWith("INSERT INTO wallet_deposits"));
    assert.ok(depositInsert);
    assert.deepEqual(depositInsert.values, [
      42, 5000, "KBZPay", "s3:v1:proofs/v1/" + "a".repeat(48) + ".jpg"
    ]);
    assert.ok(calls.some(call => call.sql.includes("pg_advisory_xact_lock")));
    assert.ok(calls.some(call => call.sql === "COMMIT"));
    assert.deepEqual(await fs.readdir(directory), []);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("HTTP multipart upload rejects invalid image bytes before storage or database writes", async () => {
  const directory = await tempDirectory();
  let stores = 0;
  let queries = 0;
  try {
    await withUploadServer({
      directory,
      pool: { async query() { queries++; return { rowCount: 1, rows: [] }; } },
      proofRuntime: { async storeUpload() { stores++; throw new Error("must not store"); } },
      proofStorage: null,
      enqueueOrphan: async () => {}
    }, async base => {
      const response = await fetch(base + "/api/customer/wallet/deposits", {
        method: "POST",
        body: form({ bytes: Buffer.from("not an image") })
      });
      assert.equal(response.status, 400);
    });
    assert.equal(stores, 0);
    assert.equal(queries, 0);
    assert.deepEqual(await fs.readdir(directory), []);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("HTTP upload cleans the S3 object and queues an orphan when wallet setup fails and object deletion fails", async () => {
  const directory = await tempDirectory();
  const deleted = [];
  const queued = [];
  const objectKey = "proofs/v1/" + "b".repeat(48) + ".png";
  try {
    await withUploadServer({
      directory,
      pool: { async query() { throw new Error("wallet database unavailable"); } },
      proofRuntime: {
        async storeUpload() {
          return { reference: "s3:v1:" + objectKey, objectKey };
        }
      },
      proofStorage: {
        async delete(input) {
          deleted.push(input.key);
          const error = new Error("provider timeout");
          error.code = "ETIMEDOUT";
          throw error;
        }
      },
      enqueueOrphan: async (_pool, reference) => queued.push(reference)
    }, async base => {
      const response = await fetch(base + "/api/customer/wallet/deposits", { method: "POST", body: form() });
      assert.equal(response.status, 500);
    });
    assert.deepEqual(deleted, [objectKey]);
    assert.deepEqual(queued, ["s3:v1:" + objectKey]);
    assert.deepEqual(await fs.readdir(directory), []);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("HTTP upload preserves an S3 object when the deposit insert outcome is ambiguous", async () => {
  const directory = await tempDirectory();
  let deletes = 0;
  const objectKey = "proofs/v1/" + "c".repeat(48) + ".jpg";
  let queryCount = 0;
  try {
    await withUploadServer({
      directory,
      pool: {
        async query(sql) {
          queryCount++;
          if (sql.startsWith("INSERT INTO wallet_deposits")) {
            const error = new Error("connection lost after request");
            error.code = "ECONNRESET";
            throw error;
          }
          return { rowCount: 1, rows: [] };
        }
      },
      proofRuntime: {
        async storeUpload() {
          return { reference: "s3:v1:" + objectKey, objectKey };
        }
      },
      proofStorage: {
        async head() { return { contentType: "image/jpeg", contentLength: JPEG.length }; },
        async delete() { deletes++; }
      },
      enqueueOrphan: async () => assert.fail("ambiguous commit must not queue deletion")
    }, async base => {
      const response = await fetch(base + "/api/customer/wallet/deposits", { method: "POST", body: form() });
      assert.equal(response.status, 500);
    });
    assert.ok(queryCount >= 5);
    assert.ok(queryCount > 2);
    assert.equal(deletes, 0);
    assert.deepEqual(await fs.readdir(directory), []);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});


test("HTTP upload preserves a local proof file when the deposit insert outcome is ambiguous", async () => {
  const directory = await tempDirectory();
  let depositInsertAttempted = false;
  try {
    await withUploadServer({
      directory,
      pool: {
        async query(sql) {
          if (sql.startsWith("INSERT INTO wallet_deposits")) {
            depositInsertAttempted = true;
            const error = new Error("connection lost after commit");
            error.code = "ECONNRESET";
            throw error;
          }
          return { rowCount: 1, rows: [] };
        }
      },
      proofRuntime: {
        async storeUpload({ file }) {
          const localPath = path.join(directory, "preserved-proof.jpg");
          await fs.rename(file.path, localPath);
          return { reference: "preserved-proof.jpg", localPath, objectKey: null };
        }
      },
      proofStorage: null,
      enqueueOrphan: async () => assert.fail("local upload must not enqueue an S3 orphan")
    }, async base => {
      const response = await fetch(base + "/api/customer/wallet/deposits", {
        method: "POST",
        body: form()
      });
      assert.equal(response.status, 500);
    });
    assert.equal(depositInsertAttempted, true);
    const files = await fs.readdir(directory);
    assert.deepEqual(files, ["preserved-proof.jpg"]);
    assert.deepEqual(await fs.readFile(path.join(directory, "preserved-proof.jpg")), JPEG);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});
