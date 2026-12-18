"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const net = require("node:net");
const { spawn } = require("node:child_process");
const path = require("node:path");
const bcrypt = require("bcryptjs");
const { Pool } = require("pg");
const { createIsolatedTestDatabase } = require("./helpers/isolated-test-db");
const { hmacSha256Hex } = require("../suppliers/base-adapter");

const ROOT = path.join(__dirname, "..");
const DB_URL = process.env.DATABASE_URL;

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

function getSetCookies(res) {
  if (typeof res.headers.getSetCookie === "function") return res.headers.getSetCookie();
  const h = res.headers.get("set-cookie");
  return h ? [h] : [];
}

function extractSid(res) {
  const item = getSetCookies(res).find(v => v.startsWith("connect.sid="));
  return item ? item.split(";")[0] : null;
}

async function req(base, urlPath, { method = "GET", cookie, csrf, body, rawBody, headers = {}, ip = "10.12.0.1" } = {}) {
  const h = { "x-forwarded-for": ip, ...headers };
  if (cookie) h.cookie = cookie;
  if (csrf) h["x-csrf-token"] = csrf;
  let fetchBody;
  if (rawBody !== undefined) {
    h["content-type"] = "application/json";
    fetchBody = rawBody;
  } else if (body !== undefined) {
    h["content-type"] = "application/json";
    fetchBody = JSON.stringify(body);
  }
  const res = await fetch(base + urlPath, { method, headers: h, body: fetchBody, signal: AbortSignal.timeout(10000) });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { res, data, text };
}

test("Supplier integration E2E (Mock Mode): PacketUP & Hexz catalog sync, pricing formula, player check, idempotent submit, timeout -> Unknown, zero wallet mutation, and signed webhooks", {
  skip: !DB_URL && "DATABASE_URL is required for supplier integration E2E tests"
}, async (t) => {
  const port = await getFreePort();
  const base = `http://127.0.0.1:${port}`;
  const adminPassword = "ci-supplier-admin-password-2026";
  const adminHash = await bcrypt.hash(adminPassword, 4);
  const puWebhookSecret = "whsec_ci_packetup_synthetic_secret";
  const hexzWebhookSecret = "whsec_ci_hexz_synthetic_secret";

  const isolatedDb = await createIsolatedTestDatabase(DB_URL, "supplier_e2e");
  const testDbUrl = isolatedDb.databaseUrl;

  let out = "";
  const child = spawn(process.execPath, ["server.pg.js"], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      NODE_ENV: "test",
      DATABASE_URL: testDbUrl,
      SESSION_SECRET: "ci-supplier-e2e-session-secret-not-for-production",
      ADMIN_USERNAME: "Amiga",
      ADMIN_PASSWORD_HASH: adminHash,
      PROOF_STORAGE_DRIVER: "local",
      SUPPLIER_LIVE_ORDERS_ENABLED: "false",
      PACKETUP_MODE: "mock",
      PACKETUP_WEBHOOK_SECRET: puWebhookSecret,
      HEXZ_MODE: "mock",
      HEXZ_WEBHOOK_SECRET: hexzWebhookSecret
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  child.stdout.on("data", b => (out = (out + b.toString()).slice(-16000)));
  child.stderr.on("data", b => (out = (out + b.toString()).slice(-16000)));

  const pool = new Pool({ connectionString: testDbUrl, max: 4 });

  t.after(async () => {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 3000);
        child.once("exit", () => { clearTimeout(timer); resolve(); });
      });
      if (child.exitCode === null) child.kill("SIGKILL");
    }
    await pool.end().catch(() => {});
    await isolatedDb.cleanup();
  });

  const deadline = Date.now() + 30000;
  while (Date.now() < deadline && !out.includes("MM GAME STORE PostgreSQL server ready")) {
    if (child.exitCode !== null) throw new Error(`Server exited early: ${out}`);
    await new Promise(r => setTimeout(r, 150));
  }
  assert.ok(out.includes("MM GAME STORE PostgreSQL server ready"), `Server did not start: ${out}`);

  // 1. Admin login
  const csrfRes = await req(base, "/api/csrf-token", { ip: "10.12.1.1" });
  assert.equal(csrfRes.res.status, 200);
  const login = await req(base, "/api/admin/login", {
    method: "POST",
    cookie: extractSid(csrfRes.res),
    csrf: csrfRes.data.csrfToken,
    ip: "10.12.1.1",
    body: { username: "Amiga", password: adminPassword }
  });
  assert.equal(login.res.status, 200);
  const adminSess = { cookie: extractSid(login.res), csrf: login.data.csrfToken };

  // 2. Verify supplier registry + runtime metadata (never leaks secrets)
  const listRes = await req(base, "/api/admin/suppliers", { cookie: adminSess.cookie, ip: "10.12.1.2" });
  assert.equal(listRes.res.status, 200);
  const packetup = listRes.data.suppliers.find(s => s.code === "PACKETUP");
  const hexz = listRes.data.suppliers.find(s => s.code === "HEXZ");
  assert.ok(packetup && hexz, "Both PACKETUP and HEXZ providers must exist");
  assert.equal(packetup.adapter.mode, "mock");
  assert.equal(hexz.adapter.mode, "mock");
  assert.ok(!listRes.text.includes(puWebhookSecret), "Webhook secret must never appear in API output");
  assert.ok(!listRes.text.includes(hexzWebhookSecret), "Hexz webhook secret must never appear in API output");

  // 3. Balance checks in Mock Mode
  const puBal = await req(base, `/api/admin/suppliers/${packetup.id}/balance`, { cookie: adminSess.cookie, ip: "10.12.1.3" });
  const hxdBal = await req(base, `/api/admin/suppliers/${hexz.id}/balance`, { cookie: adminSess.cookie, ip: "10.12.1.3" });
  assert.equal(puBal.res.status, 200);
  assert.equal(puBal.data.balance.mode, "mock");
  assert.equal(puBal.data.balance.currency, "USD");
  assert.equal(hxdBal.res.status, 200);
  assert.equal(hxdBal.data.balance.mode, "mock");

  // 4. Sync both catalogs into PostgreSQL
  const puSync = await req(base, `/api/admin/suppliers/${packetup.id}/sync-catalog`, {
    method: "POST", cookie: adminSess.cookie, csrf: adminSess.csrf, ip: "10.12.1.4"
  });
  const hxdSync = await req(base, `/api/admin/suppliers/${hexz.id}/sync-catalog`, {
    method: "POST", cookie: adminSess.cookie, csrf: adminSess.csrf, ip: "10.12.1.4"
  });
  assert.equal(puSync.res.status, 200);
  assert.ok(puSync.data.packagesUpserted >= 3);
  assert.equal(hxdSync.res.status, 200);
  assert.ok(hxdSync.data.packagesUpserted >= 3);

  // 5. Player ID validation (valid, not_found, wrong_region)
  const validPlayer = await req(base, `/api/admin/suppliers/${packetup.id}/validate-player`, {
    method: "POST", cookie: adminSess.cookie, csrf: adminSess.csrf, ip: "10.12.1.5",
    body: { productCode: "mlbb-86", playerId: "123456789", serverId: "1234" }
  });
  assert.equal(validPlayer.res.status, 200);
  assert.equal(validPlayer.data.validation.status, "valid");

  const wrongRegion = await req(base, `/api/admin/suppliers/${packetup.id}/validate-player`, {
    method: "POST", cookie: adminSess.cookie, csrf: adminSess.csrf, ip: "10.12.1.5",
    body: { productCode: "ff-100", playerId: "WRONG_REGION" }
  });
  assert.equal(wrongRegion.res.status, 200);
  assert.equal(wrongRegion.data.validation.status, "wrong_region");

  const hxdInvalid = await req(base, `/api/admin/suppliers/${hexz.id}/validate-player`, {
    method: "POST", cookie: adminSess.cookie, csrf: adminSess.csrf, ip: "10.12.1.5",
    body: { productCode: "hxd-ff-100", playerId: "INVALID_PLAYER" }
  });
  assert.equal(hxdInvalid.res.status, 200);
  assert.equal(hxdInvalid.data.validation.status, "not_found");

  // 6. Enable PACKETUP & HEXZ, map Mobile Legends 86 Diamonds, and verify pricing formula
  await req(base, `/api/admin/suppliers/${packetup.id}/status`, {
    method: "PUT", cookie: adminSess.cookie, csrf: adminSess.csrf, ip: "10.12.1.6",
    body: { enabled: true }
  });
  await req(base, `/api/admin/suppliers/${hexz.id}/status`, {
    method: "PUT", cookie: adminSess.cookie, csrf: adminSess.csrf, ip: "10.12.1.6",
    body: { enabled: true }
  });

  const gameRow = (await pool.query("SELECT id, name FROM games WHERE LOWER(name) LIKE '%mobile legends%' LIMIT 1")).rows[0];
  const pkgRow = (await pool.query("SELECT id, title FROM packages WHERE game_id=$1 ORDER BY id LIMIT 1", [gameRow.id])).rows[0];
  const puCatGame = (await pool.query(
    "SELECT id, supplier_game_code FROM supplier_catalog_games WHERE provider_id=$1 AND supplier_game_code='packetup:mobile-legends'",
    [packetup.id]
  )).rows[0];
  const puCatPkg = (await pool.query(
    "SELECT id, supplier_package_code FROM supplier_catalog_packages WHERE provider_id=$1 AND supplier_package_code='mlbb-86'",
    [packetup.id]
  )).rows[0];
  const hxdCatGame = (await pool.query(
    "SELECT id, supplier_game_code FROM supplier_catalog_games WHERE provider_id=$1 AND supplier_game_code='hexz:mobile-legends'",
    [hexz.id]
  )).rows[0];
  const hxdCatPkg = (await pool.query(
    "SELECT id, supplier_package_code FROM supplier_catalog_packages WHERE provider_id=$1 AND supplier_package_code='hxd-mlbb-86'",
    [hexz.id]
  )).rows[0];

  // Establish a deterministic prior supplier-cost baseline before mapping:
  // PacketUP starts at $1.30 while Hexz is $1.25; lowering PacketUP to $1.23
  // below must then drive the mapped store package to $1.23 (7,640 MMK).
  await pool.query(
    "UPDATE supplier_catalog_packages SET cost=1.30 WHERE id=$1 AND provider_id=$2",
    [puCatPkg.id, packetup.id]
  );

  await pool.query(
    `INSERT INTO supplier_game_mappings(provider_id, game_id, supplier_game_code, supplier_catalog_game_id, active)
     VALUES ($1,$2,$3,$4,TRUE), ($5,$2,$6,$7,TRUE)
     ON CONFLICT(provider_id, game_id) DO UPDATE SET active=TRUE, supplier_catalog_game_id=EXCLUDED.supplier_catalog_game_id`,
    [packetup.id, gameRow.id, puCatGame.supplier_game_code, puCatGame.id, hexz.id, hxdCatGame.supplier_game_code, hxdCatGame.id]
  );
  await pool.query(
    `INSERT INTO supplier_package_mappings(provider_id, package_id, supplier_package_code, supplier_catalog_package_id, active)
     VALUES ($1,$2,$3,$4,TRUE), ($5,$2,$6,$7,TRUE)
     ON CONFLICT(provider_id, package_id) DO UPDATE SET active=TRUE, supplier_catalog_package_id=EXCLUDED.supplier_catalog_package_id`,
    [packetup.id, pkgRow.id, puCatPkg.supplier_package_code, puCatPkg.id, hexz.id, hxdCatPkg.supplier_package_code, hxdCatPkg.id]
  );

  // Set store package base USD to 1.30, then lower PacketUP supplier cost 1.30 -> 1.23 to verify auto-repricing: 1.23 * 6000 * 1.035 = 7638.3 -> 7640 MMK
  await pool.query("UPDATE packages SET price_usd=1.30, price=8070 WHERE id=$1", [pkgRow.id]);
  const priceUpd = await req(base, `/api/admin/suppliers/${packetup.id}/catalog/packages/${puCatPkg.id}`, {
    method: "PUT", cookie: adminSess.cookie, csrf: adminSess.csrf, ip: "10.12.1.7",
    body: {
      supplier_game_id: puCatGame.id,
      name: "86 Diamonds",
      supplier_package_code: "mlbb-86",
      cost: 1.23,
      currency: "USD",
      active: true
    }
  });
  assert.equal(priceUpd.res.status, 200);
  // Also confirm DB pricing formula directly
  const formulaCheck = await pool.query("SELECT ROUND(1.23::numeric * 6000::numeric * (1 + 3.5::numeric/100) / 10) * 10 AS mmk");
  assert.equal(Number(formulaCheck.rows[0].mmk), 7640);

  // 7. Exercise the real customer registration + purchase API before supplier submission.
  const customerCsrf = await req(base, "/api/csrf-token", { ip: "10.12.1.20" });
  assert.equal(customerCsrf.res.status, 200);
  const customerRegister = await req(base, "/api/customer/register", {
    method: "POST",
    cookie: extractSid(customerCsrf.res),
    csrf: customerCsrf.data.csrfToken,
    ip: "10.12.1.20",
    body: {
      username: "sup_e2e_user",
      email: "sup-e2e@example.invalid",
      password: "ci-customer-password-2026"
    }
  });
  assert.equal(customerRegister.res.status, 200);
  const customerSess = {
    cookie: extractSid(customerRegister.res),
    csrf: customerRegister.data.csrfToken
  };
  const customerId = (await pool.query(
    "SELECT id FROM customers WHERE email='sup-e2e@example.invalid'"
  )).rows[0].id;
  await pool.query("INSERT INTO wallets(customer_id, balance) VALUES($1, 50000)", [customerId]);

  const customerPurchase = await req(base, "/api/orders", {
    method: "POST",
    cookie: customerSess.cookie,
    csrf: customerSess.csrf,
    ip: "10.12.1.21",
    body: { gameId: gameRow.id, packageId: pkgRow.id, playerId: "123456789", serverId: "1234" }
  });
  assert.equal(customerPurchase.res.status, 200, customerPurchase.text);
  const order1 = { id: customerPurchase.data.orderId };
  const afterCustomerPurchase = (await pool.query(
    "SELECT balance FROM wallets WHERE customer_id=$1", [customerId]
  )).rows[0];
  assert.equal(Number(afterCustomerPurchase.balance), 42360, "Customer purchase API must debit wallet exactly once");

  // Submit order1 -> selects cheapest eligible supplier (PACKETUP at $1.23 vs HEXZ at $1.25)
  const sub1 = await req(base, `/api/admin/orders/${order1.id}/supplier-submit`, {
    method: "POST", cookie: adminSess.cookie, csrf: adminSess.csrf, ip: "10.12.1.8"
  });
  assert.equal(sub1.res.status, 201);
  assert.equal(sub1.data.provider_code, "PACKETUP");
  assert.equal(sub1.data.mode, "mock");
  assert.equal(sub1.data.attempt.status, "Submitted");
  assert.equal(sub1.data.order_status, "Processing");

  // Confirm customer wallet balance was NOT touched
  const walletAfterSubmit = (await pool.query("SELECT balance FROM wallets WHERE customer_id=$1", [customerId])).rows[0];
  assert.equal(Number(walletAfterSubmit.balance), 42360, "Supplier submission must not debit the wallet a second time");

  // Duplicate submit while attempt is unresolved must be rejected (409)
  const dupSub = await req(base, `/api/admin/orders/${order1.id}/supplier-submit`, {
    method: "POST", cookie: adminSess.cookie, csrf: adminSess.csrf, ip: "10.12.1.8"
  });
  assert.equal(dupSub.res.status, 409);

  // 8. Signed PacketUP webhook delivery (order.completed) + invalid signature rejection + duplicate deduplication
  const nowSec = Math.floor(Date.now() / 1000);
  const webhookBody = JSON.stringify({
    id: "evt-pu-complete-1",
    type: "order.completed",
    created_at: new Date().toISOString(),
    data: {
      order_id: sub1.data.attempt.supplier_order_id,
      reference: sub1.data.attempt.idempotency_key,
      status: "completed"
    }
  });

  // Invalid signature rejected with 401
  const badWh = await req(base, "/api/webhooks/suppliers/PACKETUP", {
    method: "POST",
    rawBody: webhookBody,
    ip: "10.12.1.9",
    headers: {
      "x-webhook-id": "evt-pu-complete-1",
      "x-webhook-event": "order.completed",
      "x-webhook-timestamp": String(nowSec),
      "x-webhook-signature": "f".repeat(64)
    }
  });
  assert.equal(badWh.res.status, 401);

  // Valid signature marks attempt & order Completed
  const goodSig = hmacSha256Hex(puWebhookSecret, `${nowSec}\n${webhookBody}`);
  const okWh = await req(base, "/api/webhooks/suppliers/PACKETUP", {
    method: "POST",
    rawBody: webhookBody,
    ip: "10.12.1.9",
    headers: {
      "x-webhook-id": "evt-pu-complete-1",
      "x-webhook-event": "order.completed",
      "x-webhook-timestamp": String(nowSec),
      "x-webhook-signature": goodSig
    }
  });
  assert.equal(okWh.res.status, 200);
  assert.equal(okWh.data.duplicate, false);
  assert.equal(okWh.data.appliedStatus, "Completed");

  const order1AfterWh = (await pool.query("SELECT status FROM orders WHERE id=$1", [order1.id])).rows[0];
  assert.equal(order1AfterWh.status, "Completed");

  // Replaying same webhook event is idempotent (duplicate: true)
  const dupWh = await req(base, "/api/webhooks/suppliers/PACKETUP", {
    method: "POST",
    rawBody: webhookBody,
    ip: "10.12.1.9",
    headers: {
      "x-webhook-id": "evt-pu-complete-1",
      "x-webhook-event": "order.completed",
      "x-webhook-timestamp": String(nowSec),
      "x-webhook-signature": goodSig
    }
  });
  assert.equal(dupWh.res.status, 200);
  assert.equal(dupWh.data.duplicate, true);

  // 9. Timeout scenario: MUST mark attempt as Unknown and NEVER mark order Completed
  const timeoutOrder = (await pool.query(
    `INSERT INTO orders(customer_id, game_name, package_name, price, player_id, server_id, payment, status)
     VALUES($1, $2, $3, 7640, 'SIMULATE_TIMEOUT', '1234', 'Wallet', 'Pending')
     RETURNING id`,
    [customerId, gameRow.name, pkgRow.title]
  )).rows[0];

  const timeoutSub = await req(base, `/api/admin/orders/${timeoutOrder.id}/supplier-submit`, {
    method: "POST", cookie: adminSess.cookie, csrf: adminSess.csrf, ip: "10.12.1.10"
  });
  assert.equal(timeoutSub.res.status, 201);
  assert.equal(timeoutSub.data.attempt.status, "Unknown");
  const timeoutOrderRow = (await pool.query("SELECT status FROM orders WHERE id=$1", [timeoutOrder.id])).rows[0];
  assert.notEqual(timeoutOrderRow.status, "Completed", "Timed-out order MUST NEVER be marked Completed");

  // 10. Status polling & Hexz Distribution webhook flow
  // Disable PACKETUP so HEXZ is selected as next eligible supplier
  await req(base, `/api/admin/suppliers/${packetup.id}/status`, {
    method: "PUT", cookie: adminSess.cookie, csrf: adminSess.csrf, ip: "10.12.1.11",
    body: { enabled: false }
  });
  const hexzOrder = (await pool.query(
    `INSERT INTO orders(customer_id, game_name, package_name, price, player_id, server_id, payment, status)
     VALUES($1, $2, $3, 7640, '987654321', '4321', 'Wallet', 'Pending')
     RETURNING id`,
    [customerId, gameRow.name, pkgRow.title]
  )).rows[0];

  const hexzSub = await req(base, `/api/admin/orders/${hexzOrder.id}/supplier-submit`, {
    method: "POST", cookie: adminSess.cookie, csrf: adminSess.csrf, ip: "10.12.1.11"
  });
  assert.equal(hexzSub.res.status, 201);
  assert.equal(hexzSub.data.provider_code, "HEXZ");
  assert.equal(hexzSub.data.attempt.status, "Submitted");

  // Poll status on Hexz mock order -> transitions Submitted -> Completed
  const pollRes = await req(base, `/api/admin/orders/${hexzOrder.id}/supplier-attempts/${hexzSub.data.attempt.id}/poll`, {
    method: "POST", cookie: adminSess.cookie, csrf: adminSess.csrf, ip: "10.12.1.12"
  });
  assert.equal(pollRes.res.status, 200);
  assert.equal(pollRes.data.attempt.status, "Completed");
  assert.equal(pollRes.data.order_status, "Completed");

  // Supplier operations must not debit the wallet again after the customer purchase.
  const finalWallet = (await pool.query("SELECT balance FROM wallets WHERE customer_id=$1", [customerId])).rows[0];
  assert.equal(Number(finalWallet.balance), 42360);

  // 11. Failed supplier result -> Admin rejection -> one wallet refund.
  const refundPurchase = await req(base, "/api/orders", {
    method: "POST",
    cookie: customerSess.cookie,
    csrf: customerSess.csrf,
    ip: "10.12.1.22",
    body: { gameId: gameRow.id, packageId: pkgRow.id, playerId: "REFUND_PLAYER", serverId: "1234" }
  });
  assert.equal(refundPurchase.res.status, 200, refundPurchase.text);
  const refundOrderId = refundPurchase.data.orderId;
  const refundAttempt = await pool.query(
    `INSERT INTO supplier_orders
       (order_id, provider_id, idempotency_key, status, attempt_number, last_error)
     VALUES ($1, $2, $3, 'Failed', 1, 'Synthetic deterministic supplier failure')
     RETURNING id`,
    [refundOrderId, packetup.id, `refund-e2e-${refundOrderId}`]
  );
  const beforeRefund = (await pool.query(
    "SELECT balance FROM wallets WHERE customer_id=$1", [customerId]
  )).rows[0];
  const refundOrder = (await pool.query(
    "SELECT price FROM orders WHERE id=$1", [refundOrderId]
  )).rows[0];
  assert.equal(
    Number(beforeRefund.balance),
    Number(finalWallet.balance) - Number(refundOrder.price),
    "Refund purchase must debit the wallet by its recorded order price exactly once"
  );

  const rejectRefund = await req(base, `/api/admin/orders/${refundOrderId}`, {
    method: "PATCH",
    cookie: adminSess.cookie,
    csrf: adminSess.csrf,
    ip: "10.12.1.23",
    body: { status: "Rejected" }
  });
  assert.equal(rejectRefund.res.status, 200, rejectRefund.text);
  assert.equal(rejectRefund.data.refunded, true);

  const afterRefund = (await pool.query(
    "SELECT balance FROM wallets WHERE customer_id=$1", [customerId]
  )).rows[0];
  assert.equal(Number(afterRefund.balance), 42360, "Rejected order must refund the exact purchase amount");

  const duplicateReject = await req(base, `/api/admin/orders/${refundOrderId}`, {
    method: "PATCH",
    cookie: adminSess.cookie,
    csrf: adminSess.csrf,
    ip: "10.12.1.24",
    body: { status: "Rejected" }
  });
  assert.equal(duplicateReject.res.status, 409, "Repeated rejection must not refund twice");

  const refundRows = await pool.query(
    "SELECT COUNT(*)::int AS count FROM wallet_transactions WHERE customer_id=$1 AND transaction_type='REFUND' AND reference_id=$2",
    [customerId, `ORDER_REFUND:${refundOrderId}`]
  );
  assert.equal(refundRows.rows[0].count, 1, "Exactly one refund ledger entry must exist");

  await assert.rejects(
    pool.query(
      `INSERT INTO wallet_transactions(customer_id,transaction_type,amount,reference_id,description)
       VALUES($1,'REFUND',7640,$2,'duplicate refund must fail')`,
      [customerId, `ORDER_REFUND:${refundOrderId}`]
    ),
    err => err.code === "23505"
  );
});

test("Supplier admin API guard (Live Mode): rejects balance, sync-catalog, and validate-player with 409 LIVE_SUPPLIER_OPERATIONS_DISABLED before any adapter network call or catalog/pricing mutation", {
  skip: !DB_URL && "DATABASE_URL is required for supplier integration E2E tests"
}, async (t) => {
  const port = await getFreePort();
  const base = `http://127.0.0.1:${port}`;
  const adminPassword = "ci-supplier-live-guard-password-2026";
  const adminHash = await bcrypt.hash(adminPassword, 4);

  // Local loopback TCP spy proves zero outbound adapter network connections are attempted.
  let spyConnections = 0;
  const spyServer = net.createServer((socket) => {
    spyConnections += 1;
    socket.destroy();
  });
  await new Promise((resolve, reject) => {
    spyServer.listen(0, "127.0.0.1", resolve);
    spyServer.on("error", reject);
  });
  const spyPort = spyServer.address().port;
  const spyBaseUrl = `https://127.0.0.1:${spyPort}`;

  const isolatedDb = await createIsolatedTestDatabase(DB_URL, "supplier_live_guard");
  const testDbUrl = isolatedDb.databaseUrl;

  let out = "";
  const child = spawn(process.execPath, ["server.pg.js"], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      NODE_ENV: "test",
      DATABASE_URL: testDbUrl,
      SESSION_SECRET: "ci-supplier-live-guard-session-secret-not-for-production",
      ADMIN_USERNAME: "Amiga",
      ADMIN_PASSWORD_HASH: adminHash,
      PROOF_STORAGE_DRIVER: "local",
      SUPPLIER_LIVE_ORDERS_ENABLED: "false",
      PACKETUP_MODE: "live",
      PACKETUP_API_KEY: "ci_synthetic_nonreal_packetup_key",
      PACKETUP_API_SECRET: "ci_synthetic_nonreal_packetup_secret",
      PACKETUP_BASE_URL: spyBaseUrl,
      HEXZ_MODE: "live",
      HEXZ_API_KEY: "hxd_live_ci_synthetic_nonreal_key",
      HEXZ_API_SECRET: "ci_synthetic_nonreal_hexz_secret",
      HEXZ_BASE_URL: spyBaseUrl
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  child.stdout.on("data", b => (out = (out + b.toString()).slice(-16000)));
  child.stderr.on("data", b => (out = (out + b.toString()).slice(-16000)));

  const pool = new Pool({ connectionString: testDbUrl, max: 2 });

  t.after(async () => {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 3000);
        child.once("exit", () => { clearTimeout(timer); resolve(); });
      });
      if (child.exitCode === null) child.kill("SIGKILL");
    }
    await new Promise(resolve => spyServer.close(() => resolve()));
    await pool.end().catch(() => {});
    await isolatedDb.cleanup();
  });

  const deadline = Date.now() + 30000;
  while (Date.now() < deadline && !out.includes("MM GAME STORE PostgreSQL server ready")) {
    if (child.exitCode !== null) throw new Error(`Server exited early: ${out}`);
    await new Promise(r => setTimeout(r, 150));
  }
  assert.ok(out.includes("MM GAME STORE PostgreSQL server ready"), `Server did not start: ${out}`);

  const csrfRes = await req(base, "/api/csrf-token", { ip: "10.12.2.1" });
  assert.equal(csrfRes.res.status, 200);
  const login = await req(base, "/api/admin/login", {
    method: "POST",
    cookie: extractSid(csrfRes.res),
    csrf: csrfRes.data.csrfToken,
    ip: "10.12.2.1",
    body: { username: "Amiga", password: adminPassword }
  });
  assert.equal(login.res.status, 200);
  const adminSess = { cookie: extractSid(login.res), csrf: login.data.csrfToken };

  const listRes = await req(base, "/api/admin/suppliers", { cookie: adminSess.cookie, ip: "10.12.2.2" });
  assert.equal(listRes.res.status, 200);
  const packetup = listRes.data.suppliers.find(s => s.code === "PACKETUP");
  const hexz = listRes.data.suppliers.find(s => s.code === "HEXZ");
  assert.ok(packetup && hexz);
  assert.equal(packetup.adapter.mode, "live");
  assert.equal(hexz.adapter.mode, "live");

  async function snapshotCatalogAndPricing() {
    const [games, catPkgs, history, storePkgs] = await Promise.all([
      pool.query("SELECT id, provider_id, supplier_game_code, name, active FROM supplier_catalog_games ORDER BY id"),
      pool.query("SELECT id, provider_id, supplier_package_code, name, cost, currency, active FROM supplier_catalog_packages ORDER BY id"),
      pool.query("SELECT id, provider_id, supplier_catalog_package_id, old_cost, new_cost FROM supplier_price_history ORDER BY id"),
      pool.query("SELECT id, game_id, title, price, price_usd FROM packages ORDER BY id")
    ]);
    return {
      games: games.rows,
      catPkgs: catPkgs.rows,
      history: history.rows,
      storePkgs: storePkgs.rows
    };
  }

  const before = await snapshotCatalogAndPricing();

  for (const supplier of [packetup, hexz]) {
    const bal = await req(base, `/api/admin/suppliers/${supplier.id}/balance`, {
      cookie: adminSess.cookie,
      ip: "10.12.2.3"
    });
    assert.equal(bal.res.status, 409, `${supplier.code} balance must return 409 in Live mode`);
    assert.equal(bal.data.code, "LIVE_SUPPLIER_OPERATIONS_DISABLED");

    const sync = await req(base, `/api/admin/suppliers/${supplier.id}/sync-catalog`, {
      method: "POST",
      cookie: adminSess.cookie,
      csrf: adminSess.csrf,
      ip: "10.12.2.4"
    });
    assert.equal(sync.res.status, 409, `${supplier.code} sync-catalog must return 409 in Live mode`);
    assert.equal(sync.data.code, "LIVE_SUPPLIER_OPERATIONS_DISABLED");

    const validate = await req(base, `/api/admin/suppliers/${supplier.id}/validate-player`, {
      method: "POST",
      cookie: adminSess.cookie,
      csrf: adminSess.csrf,
      ip: "10.12.2.5",
      body: { productCode: "mlbb-86", playerId: "123456789", serverId: "1234" }
    });
    assert.equal(validate.res.status, 409, `${supplier.code} validate-player must return 409 in Live mode`);
    assert.equal(validate.data.code, "LIVE_SUPPLIER_OPERATIONS_DISABLED");
  }

  // Direct API status polling must also fail closed for both Live adapters.
  // Seed Submitted attempts so the route reaches the adapter polling boundary.
  for (const supplier of [packetup, hexz]) {
    const orderRes = await pool.query(
      `INSERT INTO orders
         (game_name, package_name, price, player_id, server_id, payment, status)
       VALUES ('Mobile Legends: Bang Bang', '86 Diamonds', 2500, '123456789', '1234', 'CI Test', 'Processing')
       RETURNING id`
    );
    const orderId = orderRes.rows[0].id;
    const attemptRes = await pool.query(
      `INSERT INTO supplier_orders
         (order_id, provider_id, idempotency_key, supplier_order_id, status, attempt_number)
       VALUES ($1, $2, $3, $4, 'Submitted', 1)
       RETURNING id`,
      [orderId, supplier.id, `live-poll-guard-${supplier.code.toLowerCase()}-${orderId}`, `synthetic-${supplier.code.toLowerCase()}-order`]
    );
    const attemptId = attemptRes.rows[0].id;
    const poll = await req(base, `/api/admin/orders/${orderId}/supplier-attempts/${attemptId}/poll`, {
      method: "POST",
      cookie: adminSess.cookie,
      csrf: adminSess.csrf,
      ip: "10.12.2.6"
    });
    assert.equal(poll.res.status, 409, `${supplier.code} status polling must return 409 in Live mode`);
    assert.equal(poll.data.code, "LIVE_SUPPLIER_OPERATIONS_DISABLED");
  }

  assert.equal(spyConnections, 0, "Zero adapter network calls may occur when Live mode is blocked");

  const after = await snapshotCatalogAndPricing();
  assert.deepEqual(after, before, "Catalog and store pricing tables must remain completely unchanged");
});
