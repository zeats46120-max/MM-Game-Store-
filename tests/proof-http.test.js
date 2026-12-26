"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { Readable, Writable } = require("node:stream");
const {
  findAuthorizedProofReference,
  streamPrivateProof
} = require("../proof-http");

test("proof lookup uses an allowlisted table and preserves admin authorization", async () => {
  let call;
  const reference = "a".repeat(48);
  const result = await findAuthorizedProofReference({
    pool: { async query(sql, values) { call = { sql, values }; return { rowCount: 1, rows: [{ proof_file: reference }] }; } },
    table: "orders",
    id: 12,
    session: { admin: true }
  });
  assert.equal(result, reference);
  assert.match(call.sql, /FROM orders WHERE id=\$1/);
  assert.deepEqual(call.values, [12]);
});

test("proof lookup restricts customers to their own record", async () => {
  let call;
  await findAuthorizedProofReference({
    pool: { async query(sql, values) { call = { sql, values }; return { rowCount: 1, rows: [{ proof_file: "legacy-proof.jpg" }] }; } },
    table: "wallet_deposits",
    id: 7,
    session: { customerId: 44 }
  });
  assert.match(call.sql, /FROM wallet_deposits WHERE id=\$1 AND customer_id=\$2/);
  assert.deepEqual(call.values, [7, 44]);
});

test("proof lookup rejects unauthenticated, missing and invalid source requests", async () => {
  const pool = { async query() { return { rowCount: 0, rows: [] }; } };
  await assert.rejects(
    findAuthorizedProofReference({ pool, table: "orders", id: 1, session: {} }),
    error => error.code === "PROOF_ACCESS_UNAUTHENTICATED" && error.status === 401
  );
  await assert.rejects(
    findAuthorizedProofReference({ pool, table: "orders", id: 1, session: { admin: true } }),
    error => error.code === "PROOF_NOT_FOUND" && error.status === 404
  );
  await assert.rejects(
    findAuthorizedProofReference({ pool, table: "orders; DROP TABLE customers", id: 1, session: { admin: true } }),
    error => error.code === "PROOF_SOURCE_INVALID"
  );
});

test("private proof stream sets strict private headers and streams the validated body", async () => {
  const headers = {};
  const chunks = [];
  const response = new Writable({
    write(chunk, encoding, callback) { chunks.push(Buffer.from(chunk)); callback(); }
  });
  response.set = (name, value) => { headers[name.toLowerCase()] = value; };
  const body = Buffer.from("verified-image-bytes");
  await streamPrivateProof(
    response,
    { async get() { return { body: Readable.from([body]), contentType: "image/jpeg", contentLength: body.length }; } },
    "legacy-proof.jpg"
  );
  assert.deepEqual(Buffer.concat(chunks), body);
  assert.equal(headers["content-type"], "image/jpeg");
  assert.equal(headers["content-length"], String(body.length));
  assert.equal(headers["x-content-type-options"], "nosniff");
  assert.equal(headers["cache-control"], "private, no-store");
});

test("private proof stream refuses invalid metadata before writing headers", async () => {
  const headers = {};
  const response = new Writable({ write(chunk, encoding, callback) { callback(); } });
  response.set = (name, value) => { headers[name.toLowerCase()] = value; };
  await assert.rejects(
    streamPrivateProof(
      response,
      { async get() { return { body: Readable.from([Buffer.from("x")]), contentType: "text/html", contentLength: 1 }; } },
      "bad-ref"
    ),
    error => error.code === "PROOF_RESPONSE_INVALID"
  );
  assert.deepEqual(headers, {});
});

test("private proof stream stops reading without emitting a secondary stream error on client disconnect", async () => {
  const response = new Writable({
    write(_chunk, _encoding, _callback) {
      // Keep the response backpressured until the simulated client disconnects.
    }
  });
  response.set = () => {};
  let sent = false;
  let destroyCalled = false;
  let destroyArgument = "not-called";
  const body = new Readable({
    read() {
      if (!sent) {
        sent = true;
        this.push(Buffer.alloc(1024 * 1024));
      }
    }
  });
  const originalDestroy = body.destroy.bind(body);
  body.destroy = function (error) {
    destroyCalled = true;
    destroyArgument = error;
    return originalDestroy();
  };
  const pending = streamPrivateProof(
    response,
    {
      async get() {
        return { body, contentType: "image/jpeg", contentLength: 1024 * 1024 };
      }
    },
    "proof-reference"
  );
  setImmediate(() => response.destroy());
  await assert.rejects(
    pending,
    error => error.code === "PROOF_RESPONSE_CLOSED" && error.status === 499
  );
  assert.equal(destroyCalled, true, "the private proof source stream must stop on disconnect");
  assert.equal(destroyArgument, undefined, "the request error must not be re-emitted by the source stream");
});
