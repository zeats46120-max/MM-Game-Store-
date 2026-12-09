"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const express = require("express");
const { Pool } = require("pg");
const { registerWalletDepositRoutes } = require("../wallet-deposits");

const databaseUrl = process.env.TEST_DATABASE_URL;

if (!databaseUrl) {
  test("wallet deposit API integration needs TEST_DATABASE_URL", { skip: true }, () => {});
} else {
  const schema = "mmgs_deposit_api_" + crypto.randomBytes(6).toString("hex");
  let adminPool;
  let appPool;
  let server;
  let baseUrl;

  test.before(async () => {
    adminPool = new Pool({ connectionString: databaseUrl, max: 2 });
    await adminPool.query("CREATE SCHEMA " + schema);
    appPool = new Pool({
      connectionString: databaseUrl,
      options: "-c search_path=" + schema,
      max: 8
    });

    await appPool.query("CREATE TABLE customers (id INTEGER PRIMARY KEY, username TEXT NOT NULL, email TEXT NOT NULL, referred_by_customer_id INTEGER REFERENCES customers(id))");
    await appPool.query("CREATE TABLE wallets (customer_id INTEGER PRIMARY KEY REFERENCES customers(id), balance BIGINT NOT NULL DEFAULT 0 CHECK(balance >= 0), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
    await appPool.query("CREATE TABLE wallet_deposits (id SERIAL PRIMARY KEY, customer_id INTEGER NOT NULL REFERENCES customers(id), amount BIGINT NOT NULL CHECK(amount > 0), status TEXT NOT NULL DEFAULT 'Pending' CHECK(status IN ('Pending','Completed','Rejected')), reviewed_at TIMESTAMPTZ)");
    await appPool.query("CREATE TABLE wallet_transactions (id SERIAL PRIMARY KEY, customer_id INTEGER NOT NULL REFERENCES customers(id), deposit_id INTEGER UNIQUE REFERENCES wallet_deposits(id), transaction_type TEXT NOT NULL CHECK(transaction_type IN ('DEPOSIT','REFERRAL_BONUS')), amount BIGINT NOT NULL CHECK(amount > 0), reference_id TEXT, description TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");

    await appPool.query("INSERT INTO customers(id,username,email,referred_by_customer_id) VALUES (14,'l4','l4@example.test',NULL),(13,'l3','l3@example.test',14),(12,'l2','l2@example.test',13),(11,'l1','l1@example.test',12),(10,'depositor','depositor@example.test',11),(20,'no-referrer','no-referrer@example.test',NULL),(33,'cycle-c','cycle-c@example.test',NULL),(32,'cycle-b','cycle-b@example.test',33),(31,'cycle-a','cycle-a@example.test',32),(30,'cycle-depositor','cycle-depositor@example.test',31)");
    await appPool.query("UPDATE customers SET referred_by_customer_id=31 WHERE id=33");
    await appPool.query("INSERT INTO wallet_deposits(customer_id,amount,status) VALUES (10,100000,'Pending'),(20,50000,'Pending'),(30,100000,'Pending')");

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.session = {
        admin: req.get("x-test-admin") !== "false",
        csrfToken: "deposit-api-test-csrf"
      };
      next();
    });
    app.use("/api", (req, res, next) => {
      if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
      const expected = String(req.session?.csrfToken || "");
      const supplied = String(req.get("x-csrf-token") || "");
      if (!expected || supplied !== expected) return res.status(403).json({ error: "CSRF rejected" });
      next();
    });
    const admin = (req, res, next) => req.session?.admin
      ? next()
      : res.status(401).json({ error: "Admin login required" });

    registerWalletDepositRoutes(app, { pool: appPool, admin });
    server = app.listen(0);
    await new Promise((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });
    baseUrl = "http://127.0.0.1:" + server.address().port;
  });

  test.after(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    if (appPool) await appPool.end();
    if (adminPool) {
      try {
        await adminPool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
      } finally {
        await adminPool.end();
      }
    }
  });

  async function reviewDeposit(id, status, headers = {}) {
    return fetch(baseUrl + "/api/admin/wallet/deposits/" + id, {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        "x-csrf-token": "deposit-api-test-csrf",
        ...headers
      },
      body: JSON.stringify({ status })
    });
  }

  async function balance(customerId) {
    const r = await appPool.query("SELECT balance::text AS balance FROM wallets WHERE customer_id=$1", [customerId]);
    return r.rows[0]?.balance || "0";
  }

  test("production deposit review route credits referral rewards exactly once", async t => {
    await t.test("completed deposit credits depositor and all four referral levels", async () => {
      const response = await reviewDeposit(1, "Completed");
      const body = await response.json();
      assert.equal(response.status, 200);
      assert.deepEqual(body, { ok: true, status: "Completed" });
      assert.deepEqual(await Promise.all([10,11,12,13,14].map(balance)), ["100000","1000","300","150","50"]);
      const ledger = await appPool.query("SELECT customer_id,transaction_type,amount::text AS amount,reference_id FROM wallet_transactions WHERE reference_id LIKE 'REFERRAL:1:%' ORDER BY customer_id");
      assert.deepEqual(ledger.rows.map(x => [x.customer_id,x.amount]), [[11,"1000"],[12,"300"],[13,"150"],[14,"50"]]);
    });

    await t.test("repeated completion is rejected and cannot duplicate rewards", async () => {
      const response = await reviewDeposit(1, "Completed");
      assert.equal(response.status, 409);
      const count = await appPool.query("SELECT COUNT(*)::int AS n FROM wallet_transactions WHERE reference_id LIKE 'REFERRAL:1:%'");
      assert.equal(count.rows[0].n, 4);
      assert.deepEqual(await Promise.all([11,12,13,14].map(balance)), ["1000","300","150","50"]);
    });

    await t.test("a referral cycle stops before paying the same ancestor twice", async () => {
      const response = await reviewDeposit(3, "Completed");
      assert.equal(response.status, 200);
      assert.deepEqual(await Promise.all([30,31,32,33].map(balance)), ["100000","1000","300","150"]);
      const count = await appPool.query("SELECT COUNT(*)::int AS n FROM wallet_transactions WHERE reference_id LIKE 'REFERRAL:3:%'");
      assert.equal(count.rows[0].n, 3);
    });

    await t.test("deposit without a referrer credits no referral bonus", async () => {
      const response = await reviewDeposit(2, "Completed");
      assert.equal(response.status, 200);
      assert.equal(await balance(20), "50000");
      const count = await appPool.query("SELECT COUNT(*)::int AS n FROM wallet_transactions WHERE reference_id LIKE 'REFERRAL:2:%'");
      assert.equal(count.rows[0].n, 0);
    });

    await t.test("rejected deposit does not credit depositor or referrers", async () => {
      await appPool.query("INSERT INTO customers(id,username,email) VALUES(40,'reject-user','reject@example.test')");
      await appPool.query("INSERT INTO wallet_deposits(customer_id,amount,status) VALUES(40,25000,'Pending')");
      const response = await reviewDeposit(4, "Rejected");
      assert.equal(response.status, 200);
      assert.equal(await balance(40), "0");
      const count = await appPool.query("SELECT COUNT(*)::int AS n FROM wallet_transactions WHERE customer_id=40");
      assert.equal(count.rows[0].n, 0);
    });

    await t.test("invalid review status and missing CSRF token are rejected", async () => {
      const invalid = await reviewDeposit(4, "Pending");
      assert.equal(invalid.status, 400);
      const noCsrf = await reviewDeposit(4, "Rejected", { "x-csrf-token": "" });
      assert.equal(noCsrf.status, 403);
    });

    await t.test("admin-only route rejects an unauthenticated session", async () => {
      const response = await reviewDeposit(4, "Rejected", { "x-test-admin": "false" });
      assert.equal(response.status, 401);
    });
  });
}
