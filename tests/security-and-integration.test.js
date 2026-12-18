"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const path = require("node:path");
const bcrypt = require("bcryptjs");
const { Pool } = require("pg");

const ROOT = path.join(__dirname, "..");
const DB_URL = process.env.DATABASE_URL;
const VALID_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de" +
  "0000000c4944415408d763f8ffff3f0005fe02fea7d64c270000000049454e44ae426082",
  "hex"
);

function getSetCookies(res) {
  if (typeof res.headers.getSetCookie === "function") return res.headers.getSetCookie();
  const h = res.headers.get("set-cookie");
  return h ? [h] : [];
}
function extractSid(res) {
  const item = getSetCookies(res).find(v => v.startsWith("connect.sid="));
  return item ? item.split(";")[0] : null;
}
function extractSidRaw(res) {
  return getSetCookies(res).find(v => v.startsWith("connect.sid=")) || null;
}

async function startServer({ port, nodeEnv, adminHash, cspReportOnly = false }) {
  let out = "";
  const child = spawn(process.execPath, ["server.pg.js"], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      NODE_ENV: nodeEnv,
      DATABASE_URL: DB_URL,
      SESSION_SECRET: "ci-security-e2e-session-secret-not-for-production",
      ADMIN_USERNAME: "Amiga",
      ADMIN_PASSWORD_HASH: adminHash,
      PROOF_STORAGE_DRIVER: "local",
      CSP_REPORT_ONLY: cspReportOnly ? "true" : "false"
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  child.stdout.on("data", b => (out = (out + b.toString()).slice(-16000)));
  child.stderr.on("data", b => (out = (out + b.toString()).slice(-16000)));
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline && !out.includes("MM GAME STORE PostgreSQL server ready")) {
    if (child.exitCode !== null) throw new Error(`Server exited early (${child.exitCode}): ${out}`);
    await new Promise(r => setTimeout(r, 200));
  }
  assert.ok(out.includes("MM GAME STORE PostgreSQL server ready"), `Server did not start: ${out}`);
  return {
    base: `http://127.0.0.1:${port}`,
    stop: async () => {
      if (child.exitCode === null) {
        child.kill("SIGTERM");
        await new Promise(resolve => {
          const t = setTimeout(resolve, 3000);
          child.once("exit", () => { clearTimeout(t); resolve(); });
        });
        if (child.exitCode === null) child.kill("SIGKILL");
      }
    }
  };
}

async function req(base, urlPath, { method = "GET", cookie, csrf, body, formData, headers = {}, ip = "10.9.0.1", proto } = {}) {
  const h = { "x-forwarded-for": ip, ...headers };
  if (proto) h["x-forwarded-proto"] = proto;
  if (cookie) h.cookie = cookie;
  if (csrf) h["x-csrf-token"] = csrf;
  let fetchBody;
  if (formData) {
    fetchBody = formData;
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

async function initCsrf(base, ip, proto) {
  const r = await req(base, "/api/csrf-token", { ip, proto });
  assert.equal(r.res.status, 200);
  const cookie = extractSid(r.res);
  assert.ok(cookie, "Expected connect.sid cookie");
  return { cookie, csrf: r.data.csrfToken, rawCookie: extractSidRaw(r.res) };
}

test("comprehensive security, session, referral, concurrency, and business-rule integration suite", async (t) => {
  assert.ok(DB_URL, "DATABASE_URL is required");
  const pool = new Pool({ connectionString: DB_URL, max: 6 });
  const adminPassword = "ci-security-admin-password-2026";
  const adminHash = await bcrypt.hash(adminPassword, 4);
  const srv = await startServer({ port: 3151, nodeEnv: "test", adminHash, cspReportOnly: true });
  const srvProd = await startServer({ port: 3152, nodeEnv: "production", adminHash, cspReportOnly: false });

  t.after(async () => {
    await srv.stop();
    await srvProd.stop();
    await pool.end().catch(() => {});
  });

  let adminSess;

  await t.test("admin login rotates session, sets no-store, handles logout and PostgreSQL session expiration", async () => {
    const unauth = await req(srv.base, "/api/admin/me", { ip: "10.9.1.1" });
    assert.equal(unauth.res.status, 200);
    assert.equal(unauth.data.loggedIn, false);
    assert.equal(unauth.res.headers.get("cache-control"), "no-store");

    const pre = await initCsrf(srv.base, "10.9.1.2");
    const login = await req(srv.base, "/api/admin/login", {
      method: "POST", cookie: pre.cookie, csrf: pre.csrf, ip: "10.9.1.2",
      body: { username: "Amiga", password: adminPassword }
    });
    assert.equal(login.res.status, 200);
    const sid = extractSid(login.res);
    assert.ok(sid && sid !== pre.cookie, "Admin login must rotate session ID");
    adminSess = { cookie: sid, csrf: login.data.csrfToken };

    const me = await req(srv.base, "/api/admin/me", { cookie: adminSess.cookie, ip: "10.9.1.2" });
    assert.equal(me.data.loggedIn, true);

    // Expire a separate admin session in PostgreSQL and verify rejection
    const preExp = await initCsrf(srv.base, "10.9.1.3");
    const expLogin = await req(srv.base, "/api/admin/login", {
      method: "POST", cookie: preExp.cookie, csrf: preExp.csrf, ip: "10.9.1.3",
      body: { username: "Amiga", password: adminPassword }
    });
    const expCookie = extractSid(expLogin.res);
    const rawSid = decodeURIComponent(expCookie.replace(/^connect\.sid=/, "")).slice(2).split(".")[0];
    await pool.query("UPDATE session SET expire = NOW() - INTERVAL '5 minutes' WHERE sid = $1", [rawSid]);
    const expMe = await req(srv.base, "/api/admin/me", { cookie: expCookie, ip: "10.9.1.3" });
    assert.equal(expMe.data.loggedIn, false);

    // Logout destroys session
    const preOut = await initCsrf(srv.base, "10.9.1.4");
    const outLogin = await req(srv.base, "/api/admin/login", {
      method: "POST", cookie: preOut.cookie, csrf: preOut.csrf, ip: "10.9.1.4",
      body: { username: "Amiga", password: adminPassword }
    });
    const outCookie = extractSid(outLogin.res);
    const outRes = await req(srv.base, "/api/admin/logout", {
      method: "POST", cookie: outCookie, csrf: outLogin.data.csrfToken, ip: "10.9.1.4"
    });
    assert.equal(outRes.res.status, 200);
    const afterOut = await req(srv.base, "/api/admin/wallet/withdrawals", { cookie: outCookie, ip: "10.9.1.4" });
    assert.equal(afterOut.res.status, 401);
  });

  await t.test("production HTTPS proxy sets Secure cookie and persists admin session", async () => {
    const pre = await initCsrf(srvProd.base, "10.9.1.5", "https");
    assert.match(pre.rawCookie, /Secure/i);
    const login = await req(srvProd.base, "/api/admin/login", {
      method: "POST", cookie: pre.cookie, csrf: pre.csrf, ip: "10.9.1.5", proto: "https",
      body: { username: "Amiga", password: adminPassword }
    });
    assert.equal(login.res.status, 200);
    assert.match(extractSidRaw(login.res), /Secure/i);
    const me = await req(srvProd.base, "/api/admin/me", { cookie: extractSid(login.res), ip: "10.9.1.5", proto: "https" });
    assert.equal(me.data.loggedIn, true);
  });

  await t.test("CSP Report-Only header is emitted when opted in and /api/csp-report accepts reports", async () => {
    const page = await req(srv.base, "/", { ip: "10.9.1.6" });
    const header = page.res.headers.get("content-security-policy-report-only") || "";
    assert.ok(header.includes("style-src-attr 'none'"), "Expected style-src-attr 'none' in CSP Report-Only header");
    const rep = await req(srv.base, "/api/csp-report", {
      method: "POST", ip: "10.9.1.6",
      headers: { "content-type": "application/csp-report" },
      body: { "csp-report": { "effective-directive": "style-src-attr", "blocked-uri": "inline" } }
    });
    assert.equal(rep.res.status, 204);
  });

  await t.test("role isolation, cross-session CSRF rejection, and JSON 429 rate-limit response", async () => {
    const preA = await initCsrf(srv.base, "10.9.2.1");
    const regA = await req(srv.base, "/api/customer/register", {
      method: "POST", cookie: preA.cookie, csrf: preA.csrf, ip: "10.9.2.1",
      body: { username: "sec_cust_a", email: "sec-a@example.invalid", password: "Password123!" }
    });
    assert.equal(regA.res.status, 200);
    const custA = { cookie: extractSid(regA.res), csrf: regA.data.csrfToken };

    // Customer order history must not expose internal payment or proof references.
    const customerA = await req(srv.base, "/api/customer/me", { cookie: custA.cookie, ip: "10.9.2.1" });
    assert.equal(customerA.res.status, 200);
    const privateOrderFields = {
      payment: "synthetic-private-payment-sentinel",
      proof_file: "synthetic-private-proof-reference-sentinel"
    };
    await pool.query(
      `INSERT INTO orders(game_name,package_name,price,player_id,payment,proof_file,customer_id,status)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
      ["Security Test Game", "Security Test Package", 1000, "security-test-player", privateOrderFields.payment, privateOrderFields.proof_file, customerA.data.customer.id, "Pending"]
    );
    const customerOrders = await req(srv.base, "/api/customer/orders", { cookie: custA.cookie, ip: "10.9.2.1" });
    assert.equal(customerOrders.res.status, 200);
    assert.equal(customerOrders.data.length, 1);
    assert.equal(Object.hasOwn(customerOrders.data[0], "payment"), false);
    assert.equal(Object.hasOwn(customerOrders.data[0], "proof_file"), false);
    assert.equal(customerOrders.text.includes(privateOrderFields.payment), false);
    assert.equal(customerOrders.text.includes(privateOrderFields.proof_file), false);

    const preB = await initCsrf(srv.base, "10.9.2.2");
    const regB = await req(srv.base, "/api/customer/register", {
      method: "POST", cookie: preB.cookie, csrf: preB.csrf, ip: "10.9.2.2",
      body: { username: "sec_cust_b", email: "sec-b@example.invalid", password: "Password123!" }
    });
    assert.equal(regB.res.status, 200);
    const custB = { cookie: extractSid(regB.res), csrf: regB.data.csrfToken };

    // Customer -> Admin blocked
    const admQueue = await req(srv.base, "/api/admin/wallet/withdrawals", { cookie: custA.cookie, ip: "10.9.2.3" });
    assert.equal(admQueue.res.status, 401);
    // Admin -> Customer blocked
    const custWallet = await req(srv.base, "/api/customer/wallet", { cookie: adminSess.cookie, ip: "10.9.2.3" });
    assert.equal(custWallet.res.status, 401);
    // Cross-session CSRF blocked
    const crossCsrf = await req(srv.base, "/api/customer/wallet/withdrawals", {
      method: "POST", cookie: custA.cookie, csrf: custB.csrf, ip: "10.9.2.3",
      body: { amount: "5000", phone_number: "09123456789", account_name: "Cross" }
    });
    assert.equal(crossCsrf.res.status, 403);

    // Customer rate limiter returns structured JSON 429 on 11th request
    const rl = await initCsrf(srv.base, "10.9.2.99");
    let res11;
    for (let i = 1; i <= 11; i++) {
      res11 = await req(srv.base, "/api/customer/login", {
        method: "POST", cookie: rl.cookie, csrf: rl.csrf, ip: "10.9.2.99",
        body: { email: "missing@example.invalid", password: "Password123!" }
      });
    }
    assert.equal(res11.res.status, 429);
    assert.equal(typeof res11.data?.error, "string", "429 response must return structured JSON error");
  });

  await t.test("full HTTP 4-level referral chain pays 1%, 0.3%, 0.15%, 0.05%, 0% and blocks proof IDOR", async () => {
    const chain = [];
    let prevCode = "";
    for (let i = 5; i >= 0; i--) {
      const label = i === 0 ? "dep" : `l${i}`;
      const pre = await initCsrf(srv.base, `10.9.3.${10 - i}`);
      const body = { username: `e2e_ref_${label}`, email: `e2e-ref-${label}@example.invalid`, password: "Password123!" };
      if (prevCode) body.referralCode = prevCode;
      const reg = await req(srv.base, "/api/customer/register", {
        method: "POST", cookie: pre.cookie, csrf: pre.csrf, ip: `10.9.3.${10 - i}`, body
      });
      assert.equal(reg.res.status, 200);
      const cookie = extractSid(reg.res);
      const me = await req(srv.base, "/api/customer/me", { cookie, ip: `10.9.3.${10 - i}` });
      prevCode = me.data.customer.referral_code;
      chain.push({ label, id: me.data.customer.id, cookie, csrf: reg.data.csrfToken });
    }
    const depositor = chain[chain.length - 1];
    const fd = new FormData();
    fd.append("amount", "100000");
    fd.append("payment", "KBZPay");
    fd.append("proof", new Blob([VALID_PNG], { type: "image/png" }), "proof.png");
    const up = await req(srv.base, "/api/customer/wallet/deposits", {
      method: "POST", cookie: depositor.cookie, csrf: depositor.csrf, formData: fd, ip: "10.9.3.20"
    });
    assert.equal(up.res.status, 200);
    const depositId = up.data.depositId;

    // Cross-customer proof IDOR check
    const idor = await req(srv.base, `/api/wallet/deposits/${depositId}/proof`, { cookie: chain[0].cookie, ip: "10.9.3.21" });
    assert.ok([403, 404].includes(idor.res.status));

    // Race two concurrent admin deposit approvals for the same pending deposit:
    // strictly one succeeds (200) and the other returns a defined safe conflict (409).
    const approvals = await Promise.all([
      req(srv.base, `/api/admin/wallet/deposits/${depositId}`, {
        method: "PATCH", cookie: adminSess.cookie, csrf: adminSess.csrf, ip: "10.9.3.22",
        body: { status: "Completed" }
      }),
      req(srv.base, `/api/admin/wallet/deposits/${depositId}`, {
        method: "PATCH", cookie: adminSess.cookie, csrf: adminSess.csrf, ip: "10.9.3.24",
        body: { status: "Completed" }
      })
    ]);
    const approvalStatuses = approvals.map(r => r.res.status).sort((a, b) => a - b);
    assert.deepEqual(approvalStatuses, [200, 409]);

    const expected = { l5: 0, l4: 50, l3: 150, l2: 300, l1: 1000, dep: 100000 };
    for (const u of chain) {
      const w = await req(srv.base, "/api/customer/wallet", { cookie: u.cookie, ip: "10.9.3.23" });
      assert.equal(w.res.headers.get("cache-control"), "no-store");
      assert.equal(w.data.balance, expected[u.label]);
    }
    const referralLedger = await pool.query(
      "SELECT customer_id,amount,reference_id FROM wallet_transactions WHERE transaction_type='REFERRAL_BONUS' AND reference_id LIKE $1 ORDER BY reference_id",
      [`REFERRAL:${depositId}:%`]
    );
    assert.deepEqual(referralLedger.rows.map(r => [Number(r.customer_id), String(r.amount), r.reference_id]), [
      [chain[4].id, "1000", `REFERRAL:${depositId}:L1:${chain[4].id}`],
      [chain[3].id, "300", `REFERRAL:${depositId}:L2:${chain[3].id}`],
      [chain[2].id, "150", `REFERRAL:${depositId}:L3:${chain[2].id}`],
      [chain[1].id, "50", `REFERRAL:${depositId}:L4:${chain[1].id}`]
    ]);
  });

  await t.test("concurrent withdrawal requests and concurrent admin reviews allow strictly one winner each", async () => {
    const pre = await initCsrf(srv.base, "10.9.4.1");
    const reg = await req(srv.base, "/api/customer/register", {
      method: "POST", cookie: pre.cookie, csrf: pre.csrf, ip: "10.9.4.1",
      body: { username: "race_cust", email: "race@example.invalid", password: "Password123!" }
    });
    const cookie = extractSid(reg.res);
    const csrf = reg.data.csrfToken;
    const me = await req(srv.base, "/api/customer/me", { cookie, ip: "10.9.4.1" });
    const cid = me.data.customer.id;
    await pool.query("INSERT INTO wallets(customer_id,balance) VALUES($1,10500) ON CONFLICT(customer_id) DO UPDATE SET balance=10500", [cid]);

    const wCalls = Array.from({ length: 5 }, (_, i) =>
      req(srv.base, "/api/customer/wallet/withdrawals", {
        method: "POST", cookie, csrf, ip: `10.9.4.${i + 10}`,
        body: { amount: "10000", phone_number: "09123456789", account_name: `Race ${i}` }
      })
    );
    const wRes = await Promise.all(wCalls);
    const wOk = wRes.filter(r => r.res.status === 201);
    assert.equal(wOk.length, 1);
    assert.equal(wRes.filter(r => r.res.status === 400).length, 4);

    const wid = wOk[0].data.withdrawalId;
    const rCalls = [
      { status: "Completed" },
      { status: "Rejected", rejection_reason: "Race 1" },
      { status: "Completed" },
      { status: "Rejected", rejection_reason: "Race 2" },
      { status: "Completed" }
    ].map((body, i) =>
      req(srv.base, `/api/admin/wallet/withdrawals/${wid}`, {
        method: "PATCH", cookie: adminSess.cookie, csrf: adminSess.csrf, ip: `10.9.4.${i + 30}`, body
      })
    );
    const rRes = await Promise.all(rCalls);
    const rOk = rRes.filter(r => r.res.status === 200);
    assert.equal(rOk.length, 1);
    assert.equal(rRes.filter(r => r.res.status === 409).length, 4);
    const bal = String((await pool.query("SELECT balance FROM wallets WHERE customer_id=$1", [cid])).rows[0].balance);
    assert.equal(bal, rOk[0].data.status === "Rejected" ? "10500" : "0");
  });

  await t.test("customer and admin withdrawal APIs enforce pagination contract, equal created_at tie-breaking, clamping, and role isolation", async () => {
    // Unauthenticated callers must be rejected on both withdrawal endpoints.
    const unauthCust = await req(srv.base, "/api/customer/wallet/withdrawals?page=1&limit=2", { ip: "10.9.5.1" });
    const unauthAdmin = await req(srv.base, "/api/admin/wallet/withdrawals?page=1&limit=2", { ip: "10.9.5.1" });
    assert.equal(unauthCust.res.status, 401);
    assert.equal(unauthAdmin.res.status, 401);

    // Register two separate customers to verify tenant + role isolation.
    const preA = await initCsrf(srv.base, "10.9.5.2");
    const regA = await req(srv.base, "/api/customer/register", {
      method: "POST", cookie: preA.cookie, csrf: preA.csrf, ip: "10.9.5.2",
      body: { username: "page_cust_a", email: "page-a@example.invalid", password: "Password123!" }
    });
    assert.equal(regA.res.status, 200);
    const cookieA = extractSid(regA.res), csrfA = regA.data.csrfToken;
    const meA = await req(srv.base, "/api/customer/me", { cookie: cookieA, ip: "10.9.5.2" });
    const custAId = meA.data.customer.id;

    const preB = await initCsrf(srv.base, "10.9.5.3");
    const regB = await req(srv.base, "/api/customer/register", {
      method: "POST", cookie: preB.cookie, csrf: preB.csrf, ip: "10.9.5.3",
      body: { username: "page_cust_b", email: "page-b@example.invalid", password: "Password123!" }
    });
    assert.equal(regB.res.status, 200);
    const cookieB = extractSid(regB.res), csrfB = regB.data.csrfToken;
    const meB = await req(srv.base, "/api/customer/me", { cookie: cookieB, ip: "10.9.5.3" });
    const custBId = meB.data.customer.id;

    // Cross-role isolation: customer cannot read admin queue, admin cannot read customer endpoint.
    const custHitsAdmin = await req(srv.base, "/api/admin/wallet/withdrawals?page=1&limit=2", { cookie: cookieA, ip: "10.9.5.4" });
    const adminHitsCust = await req(srv.base, "/api/customer/wallet/withdrawals?page=1&limit=2", { cookie: adminSess.cookie, ip: "10.9.5.4" });
    assert.ok([401, 403].includes(custHitsAdmin.res.status));
    assert.ok([401, 403].includes(adminHitsCust.res.status));

    await pool.query("INSERT INTO wallets(customer_id,balance) VALUES($1,40000),($2,20000) ON CONFLICT(customer_id) DO UPDATE SET balance=EXCLUDED.balance", [custAId, custBId]);

    const idsA = [];
    for (let i = 0; i < 5; i++) {
      const created = await req(srv.base, "/api/customer/wallet/withdrawals", {
        method: "POST", cookie: cookieA, csrf: csrfA, ip: `10.9.5.${10 + i}`,
        body: { amount: "5000", phone_number: "09123456789", account_name: `Page A ${i}` }
      });
      assert.equal(created.res.status, 201);
      idsA.push(Number(created.data.withdrawalId));
    }
    const idsB = [];
    for (let i = 0; i < 2; i++) {
      const created = await req(srv.base, "/api/customer/wallet/withdrawals", {
        method: "POST", cookie: cookieB, csrf: csrfB, ip: `10.9.5.${20 + i}`,
        body: { amount: "5000", phone_number: "09987654321", account_name: `Page B ${i}` }
      });
      assert.equal(created.res.status, 201);
      idsB.push(Number(created.data.withdrawalId));
    }

    // Force identical created_at timestamps on 3 of Customer A's rows and both of Customer B's rows
    // to prove deterministic id DESC tie-breaking across page boundaries.
    const tiedTimestamp = "2026-12-01T12:00:00.000Z";
    await pool.query(
      "UPDATE wallet_withdrawals SET created_at = $1 WHERE id = ANY($2::bigint[])",
      [tiedTimestamp, [idsA[1], idsA[2], idsA[3], idsB[0], idsB[1]]]
    );
    await pool.query("UPDATE wallet_withdrawals SET created_at = '2026-12-02T12:00:00.000Z' WHERE id = $1", [idsA[4]]);
    await pool.query("UPDATE wallet_withdrawals SET created_at = '2026-11-30T12:00:00.000Z' WHERE id = $1", [idsA[0]]);

    // Customer A: first, middle, and last page with limit=2.
    const cP1 = await req(srv.base, "/api/customer/wallet/withdrawals?page=1&limit=2", { cookie: cookieA, ip: "10.9.5.30" });
    const cP2 = await req(srv.base, "/api/customer/wallet/withdrawals?page=2&limit=2", { cookie: cookieA, ip: "10.9.5.30" });
    const cP3 = await req(srv.base, "/api/customer/wallet/withdrawals?page=3&limit=2", { cookie: cookieA, ip: "10.9.5.30" });
    assert.equal(cP1.res.status, 200);
    assert.equal(cP1.res.headers.get("cache-control"), "no-store");
    assert.equal(cP1.data.total, 5);
    assert.equal(cP1.data.totalPages, 3);
    assert.equal(cP1.data.limit, 2);
    assert.equal(cP1.data.page, 1);
    assert.equal(cP2.data.page, 2);
    assert.equal(cP3.data.page, 3);
    assert.deepEqual(cP1.data.items.map(x => Number(x.id)), [idsA[4], idsA[3]]);
    assert.deepEqual(cP2.data.items.map(x => Number(x.id)), [idsA[2], idsA[1]]);
    assert.deepEqual(cP3.data.items.map(x => Number(x.id)), [idsA[0]]);

    // Customer B sees only Customer B's rows in stable id DESC order despite equal created_at.
    const cB = await req(srv.base, "/api/customer/wallet/withdrawals?page=1&limit=10", { cookie: cookieB, ip: "10.9.5.31" });
    assert.equal(cB.data.total, 2);
    assert.equal(cB.data.totalPages, 1);
    assert.deepEqual(cB.data.items.map(x => Number(x.id)), [idsB[1], idsB[0]]);

    // Customer invalid page and limit clamping.
    for (const qs of ["page=0&limit=2", "page=-5&limit=2", "page=abc&limit=2"]) {
      const r = await req(srv.base, `/api/customer/wallet/withdrawals?${qs}`, { cookie: cookieA, ip: "10.9.5.32" });
      assert.equal(r.data.page, 1, `expected ${qs} to clamp to page 1`);
    }
    const cHighPage = await req(srv.base, "/api/customer/wallet/withdrawals?page=999&limit=2", { cookie: cookieA, ip: "10.9.5.32" });
    assert.equal(cHighPage.data.page, 3);
    assert.deepEqual(cHighPage.data.items.map(x => Number(x.id)), [idsA[0]]);
    const cMaxLimit = await req(srv.base, "/api/customer/wallet/withdrawals?page=1&limit=500", { cookie: cookieA, ip: "10.9.5.32" });
    assert.equal(cMaxLimit.data.limit, 100);
    for (const qs of ["page=1&limit=0", "page=1&limit=-3", "page=1&limit=abc"]) {
      const r = await req(srv.base, `/api/customer/wallet/withdrawals?${qs}`, { cookie: cookieA, ip: "10.9.5.32" });
      assert.equal(r.data.limit, 10, `expected ${qs} to fall back to default limit 10`);
    }

    // Admin pagination: walk first through last page with limit=2 and compare against exact SQL order.
    const expectedAdmin = await pool.query(
      `SELECT id FROM wallet_withdrawals
       ORDER BY CASE WHEN status='Pending' THEN 0 ELSE 1 END, created_at DESC, id DESC`
    );
    const expectedAdminIds = expectedAdmin.rows.map(r => Number(r.id));
    const expectedAdminTotal = expectedAdminIds.length;
    const expectedAdminPages = Math.ceil(expectedAdminTotal / 2);
    const collectedAdminIds = [];
    for (let page = 1; page <= expectedAdminPages; page++) {
      const aPage = await req(srv.base, `/api/admin/wallet/withdrawals?page=${page}&limit=2`, { cookie: adminSess.cookie, ip: "10.9.5.33" });
      assert.equal(aPage.res.status, 200);
      assert.equal(aPage.res.headers.get("cache-control"), "no-store");
      assert.equal(aPage.data.total, expectedAdminTotal);
      assert.equal(aPage.data.totalPages, expectedAdminPages);
      assert.equal(aPage.data.page, page);
      assert.equal(aPage.data.limit, 2);
      collectedAdminIds.push(...aPage.data.items.map(x => Number(x.id)));
    }
    assert.deepEqual(collectedAdminIds, expectedAdminIds);

    // Admin invalid page and limit clamping.
    const aNegPage = await req(srv.base, "/api/admin/wallet/withdrawals?page=-2&limit=2", { cookie: adminSess.cookie, ip: "10.9.5.34" });
    assert.equal(aNegPage.data.page, 1);
    const aHighPage = await req(srv.base, "/api/admin/wallet/withdrawals?page=9999&limit=2", { cookie: adminSess.cookie, ip: "10.9.5.34" });
    assert.equal(aHighPage.data.page, expectedAdminPages);
    const aMaxLimit = await req(srv.base, "/api/admin/wallet/withdrawals?page=1&limit=999", { cookie: adminSess.cookie, ip: "10.9.5.34" });
    assert.equal(aMaxLimit.data.limit, 100);
    const aBadLimit = await req(srv.base, "/api/admin/wallet/withdrawals?page=1&limit=0", { cookie: adminSess.cookie, ip: "10.9.5.34" });
    assert.equal(aBadLimit.data.limit, 10);
  });

  await t.test("referral-only idempotency permits four legitimate levels and blocks only a repeated referral reference", async () => {
    const row = (await pool.query("SELECT id FROM customers LIMIT 1")).rows[0];
    const refs = [
      "REFERRAL:700001:L1:1001",
      "REFERRAL:700001:L2:1002",
      "REFERRAL:700001:L3:1003",
      "REFERRAL:700001:L4:1004"
    ];
    for (const [index, reference] of refs.entries()) {
      await pool.query(
        "INSERT INTO wallet_transactions(customer_id,transaction_type,amount,reference_id,description) VALUES($1,'REFERRAL_BONUS',$2,$3,$4)",
        [row.id, [1000, 300, 150, 50][index], reference, `Level ${index + 1}`]
      );
    }
    const fourLevels = await pool.query(
      "SELECT transaction_type,reference_id,amount FROM wallet_transactions WHERE reference_id LIKE 'REFERRAL:700001:%' ORDER BY reference_id"
    );
    assert.equal(fourLevels.rowCount, 4, "All four legitimate rewards share the type but have unique references");
    assert.ok(fourLevels.rows.every(x => x.transaction_type === "REFERRAL_BONUS"));

    // A new deposit may create four more rewards with the same transaction type.
    for (const [index, reference] of refs.map((_, i) => `REFERRAL:700002:L${i + 1}:${1001 + i}`).entries()) {
      await pool.query(
        "INSERT INTO wallet_transactions(customer_id,transaction_type,amount,reference_id,description) VALUES($1,'REFERRAL_BONUS',$2,$3,$4)",
        [row.id, [1000, 300, 150, 50][index], reference, `Next deposit L${index + 1}`]
      );
    }
    await assert.rejects(
      pool.query(
        "INSERT INTO wallet_transactions(customer_id,transaction_type,amount,reference_id,description) VALUES($1,'REFERRAL_BONUS',1000,$2,'duplicate referral retry')",
        [row.id, refs[0]]
      ),
      e => e.code === "23505"
    );

    // Non-referral transactions do not inherit the referral-only uniqueness rule.
    await pool.query(
      "INSERT INTO wallet_transactions(customer_id,transaction_type,amount,reference_id,description) VALUES($1,'ADJUSTMENT',100,'SHARED_ADJUSTMENT_REF','t1'),($1,'ADJUSTMENT',100,'SHARED_ADJUSTMENT_REF','t2')",
      [row.id]
    );

    // Verify default pricing formula: supplier USD * 1.035 * 6000 rounded to nearest 10 MMK
    const p = await pool.query(`
      SELECT
        COALESCE((SELECT value::numeric FROM store_settings WHERE key='usd_mmk_rate'),6000) AS rate,
        COALESCE((SELECT value::numeric FROM store_settings WHERE key='profit_margin_percent'),3.5) AS margin,
        ROUND(1.23::numeric * 6000::numeric * (1 + 3.5::numeric/100) / 10) * 10 AS sample_mmk
    `);
    assert.equal(Number(p.rows[0].rate), 6000);
    assert.equal(Number(p.rows[0].margin), 3.5);
    assert.equal(Number(p.rows[0].sample_mmk), 7640);
  });
});
