"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { Readable } = require("node:stream");
const { registerPrivateProofDownloadRoutes } = require("../proof-storage/routes");

async function withServer({ pool, runtime }, run) {
  const app = express();
  app.use((request, response, next) => {
    try {
      request.session = request.headers["x-test-session"]
        ? JSON.parse(request.headers["x-test-session"])
        : {};
      next();
    } catch (error) {
      next(error);
    }
  });
  registerPrivateProofDownloadRoutes(app, { pool, runtime });
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  const address = server.address();
  try {
    await run("http://127.0.0.1:" + address.port);
  } finally {
    await new Promise((resolve, reject) =>
      server.close(error => error ? reject(error) : resolve())
    );
  }
}

function runtimeWith(body = "private-proof") {
  const reads = [];
  return {
    reads,
    driver: "s3",
    async openReference(input) {
      reads.push(input);
      return {
        driver: "s3",
        body: Readable.from([Buffer.from(body)]),
        contentType: "image/jpeg",
        contentLength: Buffer.byteLength(body)
      };
    }
  };
}

test("owning customer can stream a private order proof with no-store and nosniff headers", async () => {
  const calls = [];
  const pool = {
    async query(sql, values) {
      calls.push({ sql, values });
      return { rowCount: 1, rows: [{ proof_file: "s3:v1:proofs/v1/" + "a".repeat(48) + ".jpg" }] };
    }
  };
  const runtime = runtimeWith("order-proof-bytes");
  await withServer({ pool, runtime }, async base => {
    const response = await fetch(base + "/api/orders/71/proof", {
      headers: { "x-test-session": JSON.stringify({ customerId: 44 }) }
    });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "order-proof-bytes");
    assert.equal(response.headers.get("content-type"), "image/jpeg");
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  });
  assert.match(calls[0].sql, /id=\$1 AND customer_id=\$2/);
  assert.deepEqual(calls[0].values, [71, 44]);
  assert.equal(runtime.reads.length, 1);
  assert.equal(runtime.reads[0].table, "orders");
});

test("another customer cannot read an order proof and the storage adapter is never called", async () => {
  let reads = 0;
  const pool = {
    async query(sql, values) {
      assert.match(sql, /customer_id=\$2/);
      assert.deepEqual(values, [71, 99]);
      return { rowCount: 0, rows: [] };
    }
  };
  const runtime = {
    driver: "s3",
    async openReference() { reads++; throw new Error("must not read"); }
  };
  await withServer({ pool, runtime }, async base => {
    const response = await fetch(base + "/api/orders/71/proof", {
      headers: { "x-test-session": JSON.stringify({ customerId: 99 }) }
    });
    assert.equal(response.status, 404);
  });
  assert.equal(reads, 0);
});

test("logged-out visitors are denied before any database lookup", async () => {
  let queries = 0;
  const pool = { async query() { queries++; return { rowCount: 0, rows: [] }; } };
  const runtime = runtimeWith();
  await withServer({ pool, runtime }, async base => {
    const response = await fetch(base + "/api/wallet/deposits/5/proof");
    assert.equal(response.status, 401);
  });
  assert.equal(queries, 0);
  assert.equal(runtime.reads.length, 0);
});

test("admin can read a wallet deposit proof without a customer predicate", async () => {
  const calls = [];
  const pool = {
    async query(sql, values) {
      calls.push({ sql, values });
      return { rowCount: 1, rows: [{ proof_file: "legacy-proof.webp" }] };
    }
  };
  const runtime = {
    driver: "local",
    async openReference(input) {
      assert.equal(input.reference, "legacy-proof.webp");
      assert.equal(input.table, "wallet_deposits");
      return {
        driver: "s3",
        body: Readable.from([Buffer.from("deposit-proof")]),
        contentType: "image/webp",
        contentLength: 13
      };
    }
  };
  await withServer({ pool, runtime }, async base => {
    const response = await fetch(base + "/api/wallet/deposits/5/proof", {
      headers: { "x-test-session": JSON.stringify({ admin: true }) }
    });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "deposit-proof");
  });
  assert.match(calls[0].sql, /FROM wallet_deposits WHERE id=\$1$/);
  assert.deepEqual(calls[0].values, [5]);
});


test("legacy local proof references still stream from the uploads directory", async () => {
  const fs = require("node:fs/promises");
  const os = require("node:os");
  const path = require("node:path");
  const { createProofStorageRuntime } = require("../proof-storage/runtime");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mmgs-private-proof-route-"));
  try {
    await fs.writeFile(path.join(dir, "legacy-proof.webp"), "legacy-local-proof");
    const pool = {
      async query() {
        return { rowCount: 1, rows: [{ proof_file: "legacy-proof.webp" }] };
      }
    };
    const runtime = createProofStorageRuntime({ driver: "local", uploadDir: dir });
    await withServer({ pool, runtime }, async base => {
      const response = await fetch(base + "/api/wallet/deposits/9/proof", {
        headers: { "x-test-session": JSON.stringify({ customerId: 8 }) }
      });
      assert.equal(response.status, 200);
      assert.equal(await response.text(), "legacy-local-proof");
      assert.equal(response.headers.get("content-type"), "image/webp");
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("invalid proof IDs are rejected and S3 read failures return 503", async () => {
  let queries = 0;
  const pool = {
    async query() {
      queries++;
      return { rowCount: 1, rows: [{ proof_file: "s3:v1:proofs/v1/" + "b".repeat(48) + ".jpg" }] };
    }
  };
  const runtime = {
    driver: "s3",
    async openReference() {
      const error = new Error("network unavailable");
      error.code = "ECONNRESET";
      throw error;
    }
  };
  await withServer({ pool, runtime }, async base => {
    const invalid = await fetch(base + "/api/orders/not-an-id/proof", {
      headers: { "x-test-session": JSON.stringify({ admin: true }) }
    });
    assert.equal(invalid.status, 400);
    const failed = await fetch(base + "/api/orders/2/proof", {
      headers: { "x-test-session": JSON.stringify({ admin: true }) }
    });
    assert.equal(failed.status, 503);
  });
  assert.equal(queries, 1);
});

test("local proof download refuses a symlink that points outside the uploads directory", async () => {
  const fs = require("node:fs/promises");
  const os = require("node:os");
  const path = require("node:path");
  const { createProofStorageRuntime } = require("../proof-storage/runtime");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mmgs-private-proof-symlink-"));
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), "mmgs-private-proof-outside-"));
  try {
    await fs.writeFile(path.join(outside, "secret.jpg"), "must-not-leak");
    await fs.symlink(path.join(outside, "secret.jpg"), path.join(dir, "linked.jpg"));
    const pool = {
      async query() {
        return { rowCount: 1, rows: [{ proof_file: "linked.jpg" }] };
      }
    };
    const runtime = createProofStorageRuntime({ driver: "local", uploadDir: dir });
    await withServer({ pool, runtime }, async base => {
      const response = await fetch(base + "/api/wallet/deposits/10/proof", {
        headers: { "x-test-session": JSON.stringify({ admin: true }) }
      });
      assert.equal(response.status, 404);
      assert.equal(await response.text().then(text => text.includes("must-not-leak")), false);
    });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  }
});
