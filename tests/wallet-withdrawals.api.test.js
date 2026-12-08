"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const express = require("express");
const { Pool } = require("pg");
const { registerWalletWithdrawalRoutes } = require("../wallet-withdrawals");

const databaseUrl = process.env.TEST_DATABASE_URL;

if (!databaseUrl) {
  test("wallet withdrawal API integration needs TEST_DATABASE_URL", { skip: true }, () => {});
} else {
  const schema = "mmgs_withdrawal_api_" + crypto.randomBytes(6).toString("hex");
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

    await appPool.query("CREATE TABLE customers (id INTEGER PRIMARY KEY, username TEXT NOT NULL, email TEXT NOT NULL)");
    await appPool.query("CREATE TABLE wallets (customer_id INTEGER PRIMARY KEY REFERENCES customers(id), balance BIGINT NOT NULL DEFAULT 0 CHECK(balance >= 0), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
    await appPool.query("CREATE TABLE wallet_withdrawals (id SERIAL PRIMARY KEY, customer_id INTEGER NOT NULL REFERENCES customers(id), payout_amount BIGINT NOT NULL CHECK(payout_amount > 0), fee_amount BIGINT NOT NULL CHECK(fee_amount >= 0), total_debit BIGINT NOT NULL CHECK(total_debit = payout_amount + fee_amount), payment_method TEXT NOT NULL CHECK(payment_method IN ('KBZPay','WavePay')), account_name TEXT NOT NULL, account_number TEXT NOT NULL, request_key TEXT, status TEXT NOT NULL DEFAULT 'Pending' CHECK(status IN ('Pending','Completed','Rejected')), created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), reviewed_at TIMESTAMPTZ)");
    await appPool.query("CREATE UNIQUE INDEX wallet_withdrawals_customer_request_key_uidx ON wallet_withdrawals(customer_id,request_key) WHERE request_key IS NOT NULL");
    await appPool.query("CREATE TABLE wallet_transactions (id SERIAL PRIMARY KEY, customer_id INTEGER NOT NULL REFERENCES customers(id), transaction_type TEXT NOT NULL CHECK(transaction_type IN ('WITHDRAWAL_DEBIT','WITHDRAWAL_PAYOUT','WITHDRAWAL_FEE','WITHDRAWAL_REFUND')), amount BIGINT NOT NULL CHECK(amount > 0), reference_id TEXT, description TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");

    await appPool.query("INSERT INTO customers(id,username,email) VALUES (1,'customer-one','one@example.test'),(2,'customer-two','two@example.test'),(3,'customer-three','three@example.test'),(4,'customer-four','four@example.test')");
    await appPool.query("INSERT INTO wallets(customer_id,balance) VALUES (1,20000),(2,10000),(3,20000),(4,20000)");

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.session = {
        customerId: Number(req.get("x-test-customer") || 1),
        admin: req.get("x-test-admin") !== "false",
        csrfToken: "integration-test-csrf"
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
    const customer = (req, res, next) => req.session?.customerId
      ? next()
      : res.status(401).json({ error: "Customer login required" });
    const admin = (req, res, next) => req.session?.admin
      ? next()
      : res.status(401).json({ error: "Admin login required" });

    registerWalletWithdrawalRoutes(app, {
      pool: appPool,
      customer,
      admin,
      customerLimiter: (_req, _res, next) => next()
    });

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

  async function request(path, options = {}, customerId = 1) {
    return fetch(baseUrl + path, {
      ...options,
      headers: {
        ...(options.headers || {}),
        "x-test-customer": String(customerId)
      }
    });
  }

  function withdrawalBody(key, amount = 10000) {
    return {
      amount,
      request_key: key,
      payment_method: "KBZPay",
      account_name: "Test Customer",
      account_number: "09123456789"
    };
  }

  async function walletBalance(customerId) {
    const r = await appPool.query("SELECT balance::text AS balance FROM wallets WHERE customer_id=$1", [customerId]);
    return r.rows[0].balance;
  }

  test("production withdrawal routes behave correctly over HTTP and PostgreSQL", async t => {
    await t.test("creates a withdrawal and debits payout plus rounded 5% fee", async () => {
      const key = crypto.randomUUID();
      const response = await request("/api/customer/wallet/withdrawals", {
        method: "POST",
        headers: { "content-type": "application/json", "x-csrf-token": "integration-test-csrf" },
        body: JSON.stringify(withdrawalBody(key))
      }, 1);
      const body = await response.json();
      assert.equal(response.status, 200);
      assert.equal(body.payoutAmount, 10000);
      assert.equal(body.feeAmount, 500);
      assert.equal(body.totalDebit, 10500);
      assert.equal(body.balance, 9500);
      assert.equal(await walletBalance(1), "9500");
    });

    await t.test("same request key returns the original withdrawal without a second debit", async () => {
      const key = crypto.randomUUID();
      const first = await request("/api/customer/wallet/withdrawals", {
        method: "POST",
        headers: { "content-type": "application/json", "x-csrf-token": "integration-test-csrf" },
        body: JSON.stringify(withdrawalBody(key, 2000))
      }, 1);
      const firstBody = await first.json();
      const before = await walletBalance(1);
      const second = await request("/api/customer/wallet/withdrawals", {
        method: "POST",
        headers: { "content-type": "application/json", "x-csrf-token": "integration-test-csrf" },
        body: JSON.stringify(withdrawalBody(key, 2000))
      }, 1);
      const secondBody = await second.json();
      assert.equal(second.status, 200);
      assert.equal(secondBody.duplicate, true);
      assert.equal(secondBody.withdrawalId, firstBody.withdrawalId);
      assert.equal(await walletBalance(1), before);
    });

    await t.test("reusing a request key with different details is rejected", async () => {
      const key = crypto.randomUUID();
      const first = await request("/api/customer/wallet/withdrawals", {
        method: "POST",
        headers: { "content-type": "application/json", "x-csrf-token": "integration-test-csrf" },
        body: JSON.stringify(withdrawalBody(key, 1000))
      }, 1);
      assert.equal(first.status, 200);
      const before = await walletBalance(1);
      const second = await request("/api/customer/wallet/withdrawals", {
        method: "POST",
        headers: { "content-type": "application/json", "x-csrf-token": "integration-test-csrf" },
        body: JSON.stringify(withdrawalBody(key, 2000))
      }, 1);
      assert.equal(second.status, 409);
      assert.equal(await walletBalance(1), before);
    });

    await t.test("insufficient balance leaves wallet and withdrawal table unchanged", async () => {
      const key = crypto.randomUUID();
      const response = await request("/api/customer/wallet/withdrawals", {
        method: "POST",
        headers: { "content-type": "application/json", "x-csrf-token": "integration-test-csrf" },
        body: JSON.stringify(withdrawalBody(key))
      }, 2);
      const body = await response.json();
      assert.equal(response.status, 400);
      assert.equal(body.code, "WALLET_INSUFFICIENT");
      assert.equal(await walletBalance(2), "10000");
      const count = await appPool.query("SELECT COUNT(*)::int AS n FROM wallet_withdrawals WHERE customer_id=2");
      assert.equal(count.rows[0].n, 0);
    });

    await t.test("concurrent requests cannot overdraw one wallet", async () => {
      await appPool.query("UPDATE wallets SET balance=15000 WHERE customer_id=2");
      const keys = [crypto.randomUUID(), crypto.randomUUID()];
      const send = key => request("/api/customer/wallet/withdrawals", {
        method: "POST",
        headers: { "content-type": "application/json", "x-csrf-token": "integration-test-csrf" },
        body: JSON.stringify(withdrawalBody(key))
      }, 2);
      const responses = await Promise.all(keys.map(send));
      assert.deepEqual(responses.map(x => x.status).sort(), [200, 400]);
      assert.equal(await walletBalance(2), "4500");
    });

    await t.test("admin rejection refunds the full debit exactly once", async () => {
      const key = crypto.randomUUID();
      const created = await request("/api/customer/wallet/withdrawals", {
        method: "POST",
        headers: { "content-type": "application/json", "x-csrf-token": "integration-test-csrf" },
        body: JSON.stringify(withdrawalBody(key))
      }, 3);
      const createdBody = await created.json();
      await appPool.query("DELETE FROM wallets WHERE customer_id=3");
      const review = await request("/api/admin/wallet/withdrawals/" + createdBody.withdrawalId, {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-csrf-token": "integration-test-csrf" },
        body: JSON.stringify({ status: "Rejected" })
      }, 3);
      assert.equal(review.status, 200);
      assert.equal(await walletBalance(3), "20000");
      const duplicateReview = await request("/api/admin/wallet/withdrawals/" + createdBody.withdrawalId, {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-csrf-token": "integration-test-csrf" },
        body: JSON.stringify({ status: "Rejected" })
      }, 3);
      assert.equal(duplicateReview.status, 409);
      const ledger = await appPool.query("SELECT transaction_type,amount::text AS amount FROM wallet_transactions WHERE reference_id=$1 ORDER BY id", [String(createdBody.withdrawalId)]);
      assert.deepEqual(ledger.rows.map(x => [x.transaction_type, x.amount]), [["WITHDRAWAL_DEBIT", "10500"], ["WITHDRAWAL_REFUND", "10500"]]);
    });

    await t.test("admin completion records payout and fee without crediting wallet", async () => {
      const key = crypto.randomUUID();
      const created = await request("/api/customer/wallet/withdrawals", {
        method: "POST",
        headers: { "content-type": "application/json", "x-csrf-token": "integration-test-csrf" },
        body: JSON.stringify(withdrawalBody(key))
      }, 4);
      const createdBody = await created.json();
      const review = await request("/api/admin/wallet/withdrawals/" + createdBody.withdrawalId, {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-csrf-token": "integration-test-csrf" },
        body: JSON.stringify({ status: "Completed" })
      }, 4);
      assert.equal(review.status, 200);
      assert.equal(await walletBalance(4), "9500");
      const ledger = await appPool.query("SELECT transaction_type,amount::text AS amount FROM wallet_transactions WHERE reference_id=$1 ORDER BY id", [String(createdBody.withdrawalId)]);
      assert.deepEqual(ledger.rows.map(x => [x.transaction_type, x.amount]), [["WITHDRAWAL_DEBIT", "10500"], ["WITHDRAWAL_PAYOUT", "10000"], ["WITHDRAWAL_FEE", "500"]]);
    });

    await t.test("CSRF protection rejects a missing token", async () => {
      const response = await request("/api/customer/wallet/withdrawals", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(withdrawalBody(crypto.randomUUID()))
      }, 1);
      assert.equal(response.status, 403);
    });

    await t.test("customer withdrawal history is scoped to the signed-in customer", async () => {
      const response = await request("/api/customer/wallet/withdrawals", {}, 4);
      const rows = await response.json();
      assert.equal(response.status, 200);
      const expected = await appPool.query("SELECT id FROM wallet_withdrawals WHERE customer_id=4 ORDER BY id DESC");
      assert.deepEqual(rows.map(row => Number(row.id)), expected.rows.map(row => row.id));
    });
  });
}
