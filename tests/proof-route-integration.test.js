"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const express = require("express");
const multer = require("multer");
const { Readable } = require("node:stream");
const { registerPrivateProofRoutes } = require("../proof-routes");
const { createWalletDepositUploadHandler } = require("../proof-upload-handler");
const { hashProofBuffer } = require("../wallet-deposit-proof-hash");

async function withServer(app, callback) {
  const server = await new Promise(resolve => {
    const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
  });
  try {
    const address = server.address();
    await callback("http://127.0.0.1:" + address.port);
  } finally {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}

function imageBytes() {
  return Buffer.from([0xff, 0xd8, 0xff, 0x01, 0x02, 0x03]);
}

test("registered private proof GET routes enforce admin/customer ownership and private streaming", async () => {
  const calls = [];
  const app = express();
  app.use((req, res, next) => {
    const identity = req.headers["x-test-user"];
    req.session = identity === "admin" ? { admin: true } :
      identity === "customer" ? { customerId: 42 } :
      identity === "other" ? { customerId: 43 } : {};
    next();
  });
  const pool = {
    async query(sql, values) {
      calls.push({ sql, values });
      if (sql.includes("FROM orders") && values[0] === 7) {
        return { rowCount: 1, rows: [{ proof_file: "legacy-order-proof.jpg" }] };
      }
      if (sql.includes("FROM wallet_deposits") && values[0] === 9 && values[1] === 42) {
        return { rowCount: 1, rows: [{ proof_file: "s3:v1:proofs/v1/" + "a".repeat(48) + ".jpg" }] };
      }
      return { rowCount: 0, rows: [] };
    }
  };
  const body = imageBytes();
  const streamed = [];
  const storage = {
    async get(reference) {
      streamed.push(reference);
      return { body: Readable.from([body]), contentType: "image/jpeg", contentLength: body.length };
    }
  };
  registerPrivateProofRoutes(app, { pool, getStorage: () => storage, logger: { error() {} } });

  await withServer(app, async base => {
    const admin = await fetch(base + "/api/orders/7/proof", { headers: { "x-test-user": "admin" } });
    assert.equal(admin.status, 200);
    assert.equal(admin.headers.get("cache-control"), "private, no-store");
    assert.equal(admin.headers.get("x-content-type-options"), "nosniff");
    assert.equal(admin.headers.get("content-type"), "image/jpeg");
    assert.deepEqual(Buffer.from(await admin.arrayBuffer()), body);

    const owner = await fetch(base + "/api/wallet/deposits/9/proof", { headers: { "x-test-user": "customer" } });
    assert.equal(owner.status, 200);
    assert.deepEqual(Buffer.from(await owner.arrayBuffer()), body);

    const wrongOwner = await fetch(base + "/api/wallet/deposits/9/proof", { headers: { "x-test-user": "other" } });
    assert.equal(wrongOwner.status, 404);

    const anonymous = await fetch(base + "/api/orders/7/proof");
    assert.equal(anonymous.status, 401);

    const invalidId = await fetch(base + "/api/orders/not-an-id/proof", { headers: { "x-test-user": "admin" } });
    assert.equal(invalidId.status, 400);
  });

  assert.deepEqual(streamed, [
    "legacy-order-proof.jpg",
    "s3:v1:proofs/v1/" + "a".repeat(48) + ".jpg"
  ]);
  assert.ok(calls.some(call => call.sql.includes("customer_id=$2") && call.values[1] === 42));
});

async function createUploadHarness({ pool, storage, logger = { error() {} } }) {
  const uploadDir = await fs.mkdtemp(path.join(os.tmpdir(), "mmgs-proof-route-"));
  const app = express();
  app.use((req, res, next) => { req.session = { customerId: 77 }; next(); });
  const upload = multer({
    storage: multer.diskStorage({
      destination: (_req, _file, callback) => callback(null, uploadDir),
      filename: (_req, _file, callback) => callback(null, require("node:crypto").randomBytes(24).toString("hex"))
    }),
    limits: { fileSize: 5 * 1024 * 1024 },
    fileFilter: (_req, file, callback) => {
      callback(null, ["image/jpeg", "image/png", "image/webp"].includes(file.mimetype));
    }
  });
  app.post("/api/customer/wallet/deposits", upload.single("proof"),
    createWalletDepositUploadHandler({ pool, getStorage: () => storage, logger }));
  return { app, uploadDir };
}

function makeForm({ bytes = imageBytes(), amount = "5000", payment = "KBZPay", mime = "image/jpeg" } = {}) {
  const form = new FormData();
  form.append("amount", amount);
  form.append("payment", payment);
  form.append("proof", new Blob([bytes], { type: mime }), "proof.jpg");
  return form;
}

test("actual multipart wallet deposit route stores proof reference without changing deposit values", async () => {
  const reference = "s3:v1:proofs/v1/" + "b".repeat(48) + ".jpg";
  const queries = [];
  let storedBody = null;
  const pool = {
    async query(sql, values) {
      queries.push({ sql, values });
      if (sql.startsWith("SELECT id FROM wallet_deposits WHERE proof_sha256=$1")) return { rows: [], rowCount: 0 };
      if (sql.startsWith("INSERT INTO wallet_deposits")) return { rows: [{ id: 501 }], rowCount: 1 };
      return { rows: [], rowCount: 1 };
    }
  };
  const storage = {
    async put(payload) { storedBody = payload.body; return { reference }; },
    async deleteReference() { assert.fail("successful upload must not compensate"); }
  };
  const { app, uploadDir } = await createUploadHarness({ pool, storage });
  try {
    await withServer(app, async base => {
      const response = await fetch(base + "/api/customer/wallet/deposits", {
        method: "POST", body: makeForm()
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { ok: true, depositId: 501 });
    });
    assert.deepEqual(storedBody, imageBytes());
    const deposit = queries.find(call => call.sql.startsWith("INSERT INTO wallet_deposits"));
    assert.deepEqual(deposit.values, [77, 5000, "KBZPay", reference, hashProofBuffer(imageBytes())]);
    assert.deepEqual(await fs.readdir(uploadDir), []);
  } finally {
    await fs.rm(uploadDir, { recursive: true, force: true });
  }
});

test("multipart wallet deposit rejects a proof already used by another deposit before storage", async () => {
  const calls=[];
  const pool={async query(sql,values){
    calls.push({sql,values});
    if(sql.startsWith("SELECT id FROM wallet_deposits WHERE proof_sha256=$1"))return {rowCount:1,rows:[{id:88}]};
    assert.fail("duplicate proof must be rejected before Wallet or deposit writes");
  }};
  const storage={async put(){assert.fail("duplicate proof must not be stored twice");}};
  const {app,uploadDir}=await createUploadHarness({pool,storage});
  try{
    await withServer(app,async base=>{
      const response=await fetch(base+"/api/customer/wallet/deposits",{method:"POST",body:makeForm()});
      assert.equal(response.status,409);
      assert.match((await response.json()).error,/Screenshot/);
    });
    assert.equal(calls.length,1);
    assert.equal(calls[0].values[0],hashProofBuffer(imageBytes()));
    assert.deepEqual(await fs.readdir(uploadDir),[]);
  }finally{await fs.rm(uploadDir,{recursive:true,force:true});}
});

test("concurrent duplicate proof insert compensates the losing S3 object and returns conflict", async () => {
  const reference="s3:v1:proofs/v1/"+"8".repeat(48)+".jpg";
  const deleted=[];
  const pool={async query(sql){
    if(sql.startsWith("SELECT id FROM wallet_deposits WHERE proof_sha256=$1"))return {rowCount:0,rows:[]};
    if(sql.startsWith("INSERT INTO wallets"))return {rowCount:1,rows:[]};
    if(sql.startsWith("INSERT INTO wallet_deposits"))throw Object.assign(new Error("duplicate proof hash"),{code:"23505",constraint:"wallet_deposits_proof_sha256_uidx"});
    if(sql.startsWith("SELECT 1 FROM wallet_deposits"))return {rowCount:0,rows:[]};
    return {rowCount:1,rows:[]};
  }};
  const storage={async put(){return {reference};},async deleteReference(value){deleted.push(value);}};
  const {app,uploadDir}=await createUploadHarness({pool,storage});
  try{
    await withServer(app,async base=>{
      const response=await fetch(base+"/api/customer/wallet/deposits",{method:"POST",body:makeForm()});
      assert.equal(response.status,409);
    });
    assert.deepEqual(deleted,[reference]);
    assert.deepEqual(await fs.readdir(uploadDir),[]);
  }finally{await fs.rm(uploadDir,{recursive:true,force:true});}
});

test("multipart upload rejects fake image bytes and cleans its temporary file", async () => {
  let putCalls = 0;
  const pool = { async query() { assert.fail("invalid image must not reach the database"); } };
  const storage = { async put() { putCalls += 1; return { reference: "unused" }; } };
  const { app, uploadDir } = await createUploadHarness({ pool, storage });
  try {
    await withServer(app, async base => {
      const response = await fetch(base + "/api/customer/wallet/deposits", {
        method: "POST", body: makeForm({ bytes: Buffer.from("not an image") })
      });
      assert.equal(response.status, 400);
    });
    assert.equal(putCalls, 0);
    assert.deepEqual(await fs.readdir(uploadDir), []);
  } finally {
    await fs.rm(uploadDir, { recursive: true, force: true });
  }
});

test("database insert failure compensates only after confirming no deposit references the proof", async () => {
  const reference = "s3:v1:proofs/v1/" + "c".repeat(48) + ".png";
  const calls = [];
  const pool = {
    async query(sql) {
      if (sql.startsWith("SELECT id FROM wallet_deposits WHERE proof_sha256=$1")) return { rowCount: 0, rows: [] };
      if (sql.startsWith("INSERT INTO wallet_deposits")) {
        throw Object.assign(new Error("constraint rejected"), { code: "23514" });
      }
      if (sql.startsWith("SELECT 1 FROM wallet_deposits")) return { rowCount: 0, rows: [] };
      return { rows: [], rowCount: 1 };
    }
  };
  const storage = {
    async put() { return { reference }; },
    async deleteReference(ref) { calls.push(ref); }
  };
  const { app, uploadDir } = await createUploadHarness({ pool, storage });
  try {
    await withServer(app, async base => {
      const response = await fetch(base + "/api/customer/wallet/deposits", {
        method: "POST", body: makeForm({ bytes: Buffer.from([137,80,78,71,13,10,26,10,1]), mime: "image/png" })
      });
      assert.equal(response.status, 500);
    });
    assert.deepEqual(calls, [reference]);
    assert.deepEqual(await fs.readdir(uploadDir), []);
  } finally {
    await fs.rm(uploadDir, { recursive: true, force: true });
  }
});

test("ambiguous database insert outcome preserves a proof already referenced by a committed deposit", async () => {
  const reference = "s3:v1:proofs/v1/" + "e".repeat(48) + ".jpg";
  const calls = [];
  let committed = false;
  const pool = {
    async query(sql) {
      if (sql.startsWith("SELECT id FROM wallet_deposits WHERE proof_sha256=$1")) return { rowCount: 0, rows: [] };
      if (sql.startsWith("INSERT INTO wallet_deposits")) {
        committed = true;
        throw Object.assign(new Error("connection lost after commit"), { code: "08006" });
      }
      if (sql.startsWith("SELECT 1 FROM wallet_deposits")) {
        assert.fail("ambiguous connection failure must not rely on a follow-up visibility query");
      }
      return { rows: [], rowCount: 1 };
    }
  };
  const storage = {
    async put() { return { reference }; },
    async deleteReference(ref) { calls.push(ref); }
  };
  const { app, uploadDir } = await createUploadHarness({ pool, storage });
  try {
    await withServer(app, async base => {
      const response = await fetch(base + "/api/customer/wallet/deposits", {
        method: "POST", body: makeForm()
      });
      assert.equal(response.status, 500);
    });
    assert.deepEqual(calls, [], "a possibly committed deposit must retain its proof object");
    assert.deepEqual(await fs.readdir(uploadDir), []);
  } finally {
    await fs.rm(uploadDir, { recursive: true, force: true });
  }
});

test("ambiguous database connection failure defers proof deletion even when no row is currently visible", async () => {
  const reference = "s3:v1:proofs/v1/" + "9".repeat(48) + ".png";
  const calls = [];
  const logs = [];
  const pool = {
    async query(sql) {
      if (sql.startsWith("SELECT id FROM wallet_deposits WHERE proof_sha256=$1")) return { rowCount: 0, rows: [] };
      if (sql.startsWith("INSERT INTO wallet_deposits")) {
        throw Object.assign(new Error("connection lost during commit"), { code: "08006" });
      }
      if (sql.startsWith("SELECT 1 FROM wallet_deposits")) {
        assert.fail("a visibility check cannot prove an in-flight commit will not finish");
      }
      return { rows: [], rowCount: 1 };
    }
  };
  const storage = {
    async put() { return { reference }; },
    async deleteReference(ref) { calls.push(ref); }
  };
  const { app, uploadDir } = await createUploadHarness({
    pool, storage, logger: { error(...args) { logs.push(args); } }
  });
  try {
    await withServer(app, async base => {
      const response = await fetch(base + "/api/customer/wallet/deposits", {
        method: "POST", body: makeForm()
      });
      assert.equal(response.status, 500);
    });
    assert.deepEqual(calls, [], "ambiguous connection failure must never delete the proof");
    assert.ok(logs.some(entry => entry[0] === "PROOF_CLEANUP_DEFERRED" &&
      entry[1]?.reason === "ambiguous_database_outcome"));
    assert.deepEqual(await fs.readdir(uploadDir), []);
  } finally {
    await fs.rm(uploadDir, { recursive: true, force: true });
  }
});

test("unknown database persistence state defers deletion instead of risking a live proof", async () => {
  const reference = "s3:v1:proofs/v1/" + "f".repeat(48) + ".webp";
  const calls = [];
  const logs = [];
  const pool = {
    async query(sql) {
      if (sql.startsWith("SELECT id FROM wallet_deposits WHERE proof_sha256=$1")) return { rowCount: 0, rows: [] };
      if (sql.startsWith("INSERT INTO wallet_deposits")) {
        throw Object.assign(new Error("constraint rejected"), { code: "23514" });
      }
      if (sql.startsWith("SELECT 1 FROM wallet_deposits")) {
        throw Object.assign(new Error("verification query unavailable"), { code: "08006" });
      }
      return { rows: [], rowCount: 1 };
    }
  };
  const storage = {
    async put() { return { reference }; },
    async deleteReference(ref) { calls.push(ref); }
  };
  const { app, uploadDir } = await createUploadHarness({
    pool, storage, logger: { error(...args) { logs.push(args); } }
  });
  try {
    await withServer(app, async base => {
      const response = await fetch(base + "/api/customer/wallet/deposits", {
        method: "POST", body: makeForm()
      });
      assert.equal(response.status, 500);
    });
    assert.deepEqual(calls, [], "unknown persistence state must never trigger destructive compensation");
    assert.ok(logs.some(entry => entry[0] === "PROOF_CLEANUP_DEFERRED"));
    assert.deepEqual(await fs.readdir(uploadDir), []);
  } finally {
    await fs.rm(uploadDir, { recursive: true, force: true });
  }
});

test("failed immediate compensation is persisted to the deletion outbox", async () => {
  const reference = "s3:v1:proofs/v1/" + "d".repeat(48) + ".jpg";
  const outbox = [];
  const pool = {
    async query(sql, values) {
      if (sql.startsWith("SELECT id FROM wallet_deposits WHERE proof_sha256=$1")) return { rowCount: 0, rows: [] };
      if (sql.startsWith("INSERT INTO wallet_deposits")) {
        throw Object.assign(new Error("constraint rejected"), { code: "23514" });
      }
      if (sql.startsWith("SELECT 1 FROM wallet_deposits")) return { rowCount: 0, rows: [] };
      if (sql.startsWith("INSERT INTO proof_deletion_outbox")) outbox.push(values);
      return { rows: [], rowCount: 1 };
    }
  };
  const storage = {
    async put() { return { reference }; },
    async deleteReference() { throw Object.assign(new Error("private provider details"), { code: "ETIMEDOUT" }); }
  };
  const { app, uploadDir } = await createUploadHarness({ pool, storage });
  try {
    await withServer(app, async base => {
      const response = await fetch(base + "/api/customer/wallet/deposits", {
        method: "POST", body: makeForm()
      });
      assert.equal(response.status, 500);
    });
    assert.deepEqual(outbox, [[-1, reference]]);
    assert.deepEqual(await fs.readdir(uploadDir), []);
  } finally {
    await fs.rm(uploadDir, { recursive: true, force: true });
  }
});

test("server registers private proof routes after session middleware and before API CSRF middleware", async () => {
  const serverSource = await fs.readFile(path.join(__dirname, "..", "server.pg.js"), "utf8");
  const sessionIndex = serverSource.indexOf("app.use(createSessionMiddleware({");
  const proofRouteIndex = serverSource.indexOf("registerPrivateProofRoutes(app,");
  const csrfIndex = serverSource.indexOf('app.use("/api",');

  assert.notEqual(sessionIndex, -1, "express-session middleware must be present");
  assert.notEqual(proofRouteIndex, -1, "private proof routes must be registered");
  assert.notEqual(csrfIndex, -1, "API CSRF middleware must be present");
  assert.ok(sessionIndex < proofRouteIndex, "session middleware must run before private proof routes");
  assert.ok(proofRouteIndex < csrfIndex, "private GET proof routes must remain before API CSRF middleware");
  assert.ok(serverSource.includes('customer,\n  customerDepositLimiter,\n  uploadProof,'));
  assert.ok(serverSource.includes('const customerDepositLimiter=rateLimit({windowMs:900000,limit:5'));
  assert.equal(serverSource.indexOf("registerPrivateProofRoutes(app,", proofRouteIndex + 1), -1,
    "private proof routes must be registered exactly once");
});
