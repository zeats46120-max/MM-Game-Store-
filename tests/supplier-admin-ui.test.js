"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const { spawn, execFileSync } = require("node:child_process");
const { setTimeout: delay } = require("node:timers/promises");
const bcrypt = require("bcryptjs");
const { Pool } = require("pg");
const { createIsolatedTestDatabase } = require("./helpers/isolated-test-db");

const ROOT = path.join(__dirname, "..");

function findChromium() {
  const candidates = [
    process.env.CHROMIUM_PATH,
    "/repl/tools/bin/chromium",
    "chromium",
    "chromium-browser",
    "google-chrome"
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (path.isAbsolute(candidate)) {
      if (fs.existsSync(candidate)) return candidate;
    } else {
      try {
        const resolved = execFileSync("which", [candidate], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
        if (resolved) return resolved;
      } catch (_) {}
    }
  }
  return null;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
    server.on("error", reject);
  });
}

const CHROMIUM = findChromium();
const REQUIRE_CHROMIUM = process.env.REQUIRE_CHROMIUM === "1";

test("Supplier Admin UI static DOM/CSP contract preserves existing tabs and blocks live actions", () => {
  const adminHtml = fs.readFileSync(path.join(ROOT, "public/admin.html"), "utf8");
  const adminJs = fs.readFileSync(path.join(ROOT, "public/js/admin-page.js"), "utf8");

  // 1. JS parses cleanly without syntax errors.
  assert.doesNotThrow(() => new Function(adminJs));

  // 2. Existing Supplier UI structure is preserved (not rebuilt/replaced).
  for (const id of [
    "suppliersPage",
    "supplierList",
    "supplierDetail",
    "supplierDetailTabs",
    "supplierTabDetails",
    "supplierTabCatalog",
    "supplierTabGames",
    "supplierTabPackages",
    "supplierTabPricing"
  ]) {
    assert.ok(adminHtml.includes(`id="${id}"`), `Expected existing Supplier UI element #${id}`);
  }

  // 3. New delegated actions exist and no inline event handlers or style attributes were added.
  for (const action of [
    "supplier-check-balance",
    "supplier-sync-catalog",
    "supplier-validate-player",
    "poll-supplier-attempt"
  ]) {
    assert.ok(adminJs.includes(`'${action}'`), `Expected delegated action ${action} in admin-page.js`);
  }
  assert.doesNotMatch(adminHtml, /\son[a-z]+\s*=/i);
  assert.doesNotMatch(adminHtml, /\sstyle\s*=/i);
  assert.doesNotMatch(adminJs, /\sstyle\s*=\s*["']/i);
  assert.ok(adminJs.includes("isSupplierAdapterSafeMode"), "Expected explicit safe-mode gate in admin-page.js");
});

test("Supplier Admin UI browser E2E: Runtime panel, manual Balance Check, confirmed Catalog Sync, escaped Player Validation, manual Poll Status, error states, zero wallet mutation, and zero CSP violations", {
  skip: (!process.env.DATABASE_URL && "DATABASE_URL is required") ||
        (!CHROMIUM && !REQUIRE_CHROMIUM && "Chromium binary is not installed in this environment")
}, async () => {
  assert.ok(CHROMIUM, "Chromium is required when REQUIRE_CHROMIUM=1");
  const port = await getFreePort();
  const debugPort = await getFreePort();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mmgs-supplier-ui-"));
  const password = "supplier-ui-synthetic-password";
  const hash = await bcrypt.hash(password, 4);
  const cspReports = [];
  const isolatedDb = await createIsolatedTestDatabase(process.env.DATABASE_URL, "supplier_ui");
  const testDbUrl = isolatedDb.databaseUrl;

  const server = spawn(process.execPath, ["server.pg.js"], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      NODE_ENV: "test",
      DATABASE_URL: testDbUrl,
      SESSION_SECRET: "supplier-ui-browser-session-secret-1234567890",
      ADMIN_USERNAME: "Amiga",
      ADMIN_PASSWORD_HASH: hash,
      PROOF_STORAGE_DRIVER: "local",
      CSP_REPORT_ONLY: "true",
      SUPPLIER_LIVE_ORDERS_ENABLED: "false",
      PACKETUP_API_KEY: "",
      PACKETUP_API_SECRET: "",
      HEXZ_API_KEY: "",
      HEXZ_API_SECRET: ""
    },
    stdio: ["ignore", "pipe", "pipe"]
  });

  let serverLogs = "";
  const capture = chunk => {
    const text = chunk.toString();
    serverLogs = (serverLogs + text).slice(-12000);
    for (const line of text.split(/\r?\n/)) {
      if (line.includes("[CSP_REPORT]")) cspReports.push(line.trim());
    }
  };
  server.stdout.on("data", capture);
  server.stderr.on("data", capture);

  let chrome = null;
  let socket = null;
  const pool = new Pool({ connectionString: testDbUrl, max: 2 });

  try {
    for (let i = 0; i < 150 && !serverLogs.includes("MM GAME STORE PostgreSQL server ready"); i++) {
      if (server.exitCode !== null) throw new Error("Server exited early: " + serverLogs);
      await delay(200);
    }
    assert.ok(serverLogs.includes("MM GAME STORE PostgreSQL server ready"), "Server did not start in time");

    // Seed PacketUP & Hexz providers (disabled), customer + wallet, and an order with Unknown + missing-ID attempts.
    const puRes = await pool.query(
      `INSERT INTO supplier_providers(code, name, base_url, enabled)
       VALUES('PACKETUP', 'PacketUP HUB', 'https://packetuphub.com/api', FALSE)
       ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name, enabled = FALSE
       RETURNING id`
    );
    const packetupId = Number(puRes.rows[0].id);

    await pool.query(
      `INSERT INTO supplier_providers(code, name, base_url, enabled)
       VALUES('HEXZ', 'Hexz Distribution', 'https://api.hexzdistribution.com/v1', FALSE)
       ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name, enabled = FALSE`
    );

    const custRes = await pool.query(
      `INSERT INTO customers(username, email, password_hash, referral_code)
       VALUES($1, $2, 'hash', $3)
       RETURNING id`,
      [`ui_cust_${Date.now()}`, `ui_${Date.now()}@example.invalid`, `UIREF${Date.now().toString().slice(-6)}`]
    );
    const customerId = Number(custRes.rows[0].id);
    await pool.query("INSERT INTO wallets(customer_id, balance) VALUES($1, 75000)", [customerId]);

    const orderRes = await pool.query(
      `INSERT INTO orders(customer_id, game_name, package_name, price, player_id, server_id, payment, status)
       VALUES($1, 'Mobile Legends', '86 Diamonds', 7640, '987654321', '2026', 'Wallet', 'Processing')
       RETURNING id`,
      [customerId]
    );
    const orderId = Number(orderRes.rows[0].id);

    const unknownAttemptRes = await pool.query(
      `INSERT INTO supplier_orders(order_id, provider_id, attempt_number, idempotency_key, supplier_order_id, status, attempts, last_error)
       VALUES($1, $2, 1, $3, 'mock_pu_unknown_ui_1', 'Unknown', 1, 'Simulated timeout')
       RETURNING id`,
      [orderId, packetupId, `mmgs-ui-order-${orderId}-attempt-1`]
    );
    const unknownAttemptId = Number(unknownAttemptRes.rows[0].id);

    const missingIdAttemptRes = await pool.query(
      `INSERT INTO supplier_orders(order_id, provider_id, attempt_number, idempotency_key, supplier_order_id, status, attempts, last_error)
       VALUES($1, $2, 2, $3, NULL, 'Submitted', 1, NULL)
       RETURNING id`,
      [orderId, packetupId, `mmgs-ui-order-${orderId}-attempt-2`]
    );
    const missingIdAttemptId = Number(missingIdAttemptRes.rows[0].id);

    const initialOrderCount = Number((await pool.query("SELECT COUNT(*)::int AS c FROM orders")).rows[0].c);

    chrome = spawn(CHROMIUM, [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--no-first-run",
      "--no-default-browser-check",
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${path.join(tmpDir, "chrome")}`,
      "--window-size=1280,900",
      "about:blank"
    ], { stdio: "ignore" });

    let reqId = 0;
    const waiters = new Map();
    const cdp = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++reqId;
      const timer = setTimeout(() => { waiters.delete(id); reject(new Error("CDP timeout: " + method)); }, 30000);
      waiters.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ id, method, params }));
    });
    const evaluate = async expression => {
      const res = await cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
      if (res.exceptionDetails) {
        throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || "Browser eval error");
      }
      return res.result?.value;
    };
    const waitFor = async (fn, label, timeoutMs = 30000) => {
      const deadline = Date.now() + timeoutMs;
      let lastValue = null;
      while (Date.now() < deadline) {
        lastValue = await fn();
        if (lastValue) return lastValue;
        await delay(150);
      }
      throw new Error(`Timed out waiting for ${label} (last=${JSON.stringify(lastValue)})`);
    };

    for (let i = 0; i < 80; i++) {
      try {
        const targets = await fetch(`http://127.0.0.1:${debugPort}/json/list`).then(r => r.json());
        const page = targets.find(t => t.type === "page" && t.webSocketDebuggerUrl);
        if (page) {
          socket = new WebSocket(page.webSocketDebuggerUrl);
          await new Promise((resolve, reject) => {
            socket.addEventListener("open", resolve, { once: true });
            socket.addEventListener("error", reject, { once: true });
          });
          socket.addEventListener("message", event => {
            const msg = JSON.parse(event.data);
            if (msg.id && waiters.has(msg.id)) {
              const w = waiters.get(msg.id);
              clearTimeout(w.timer);
              waiters.delete(msg.id);
              msg.error ? w.reject(new Error(msg.error.message)) : w.resolve(msg.result || {});
            }
          });
          break;
        }
      } catch (_) {}
      await delay(200);
    }
    assert.ok(socket, "Chromium DevTools page target did not become ready");

    await cdp("Page.enable");
    await cdp("Runtime.enable");
    await cdp("Page.addScriptToEvaluateOnNewDocument", {
      source: `
        window.__cspViolations = [];
        window.__fetchCalls = [];
        window.__confirmCalls = [];
        window.__nextConfirm = false;
        window.__fetchOverride = null;
        document.addEventListener("securitypolicyviolation", event => {
          window.__cspViolations.push({
            effectiveDirective: event.effectiveDirective,
            violatedDirective: event.violatedDirective,
            blockedURI: event.blockedURI
          });
        });
        const origFetch = window.fetch.bind(window);
        window.fetch = async function(input, init) {
          const url = typeof input === "string" ? input : (input && input.url) || "";
          const method = (init && init.method) || "GET";
          window.__fetchCalls.push({ method, url });
          if (typeof window.__fetchOverride === "function") {
            const custom = await window.__fetchOverride(url, init);
            if (custom) return custom;
          }
          return origFetch(input, init);
        };
        window.confirm = function(msg) {
          window.__confirmCalls.push(String(msg || ""));
          return Boolean(window.__nextConfirm);
        };
      `
    });

    // Login to /admin (wait for external admin-page.js to load and bind listeners)
    await cdp("Page.navigate", { url: `http://127.0.0.1:${port}/admin` });
    await waitFor(
      async () => evaluate(`Boolean(document.querySelector('#login input[name="password"]') && typeof openSupplierDetail === 'function')`),
      "admin-page.js ready"
    );
    await evaluate(`(() => {
      document.querySelector('#login input[name="password"]').value = ${JSON.stringify(password)};
      document.querySelector('#login').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      return true;
    })()`);

    let loggedIn = false;
    for (let i = 0; i < 40; i++) {
      await delay(200);
      loggedIn = await evaluate(`(() => {
        const p = document.querySelector('#panel');
        return Boolean(p && !p.classList.contains('hidden'));
      })()`);
      if (loggedIn) break;
    }
    assert.ok(loggedIn, "Admin login did not complete");

    // 1. Navigate to Suppliers page and open PacketUP HUB details.
    await evaluate(`(() => {
      document.querySelector('[data-admin-action="page"][data-admin-value="suppliers"]').click();
      return true;
    })()`);
    await waitFor(async () => {
      const state = await evaluate(`(() => ({
        found: Boolean(document.querySelector('[data-admin-action="open-supplier-detail"][data-admin-id="${packetupId}"]')),
        pageHidden: document.querySelector('#suppliersPage')?.classList.contains('hidden'),
        listText: (document.querySelector('#supplierList')?.textContent || '').slice(0, 120),
        fetches: window.__fetchCalls.slice(-5)
      }))()`);
      return state.found ? state : null;
    }, "PacketUP supplier card");

    await evaluate(`(() => {
      const card = document.querySelector('[data-admin-action="open-supplier-detail"][data-admin-id="${packetupId}"]');
      if (!card) throw new Error('PacketUP supplier card not found');
      card.click();
      return true;
    })()`);

    let runtimeDom = null;
    for (let i = 0; i < 30; i++) {
      await delay(200);
      runtimeDom = await evaluate(`(() => {
        const panel = document.querySelector('#supplierAdapterRuntimePanel');
        if (!panel) return null;
        return {
          providerCode: document.querySelector('#supplierRuntimeProviderCode')?.textContent || '',
          availability: document.querySelector('#supplierRuntimeAvailability')?.textContent || '',
          mode: document.querySelector('#supplierRuntimeMode')?.textContent || '',
          badge: document.querySelector('#supplierAdapterModeBadge')?.textContent || '',
          readiness: document.querySelector('#supplierRuntimeReadiness')?.textContent || '',
          balanceBtnDisabled: document.querySelector('#supplierBalanceCheckBtn')?.disabled,
          syncBtnDisabled: document.querySelector('#supplierSyncCatalogBtn')?.disabled,
          validateBtnDisabled: document.querySelector('#supplierValidatePlayerBtn')?.disabled,
          balanceCalls: window.__fetchCalls.filter(c => c.url.includes('/balance')).length,
          tabsCount: document.querySelectorAll('#supplierDetailTabs .status-tab').length
        };
      })()`);
      if (runtimeDom) break;
    }
    assert.ok(runtimeDom, "Supplier Adapter Runtime panel did not render");
    assert.equal(runtimeDom.providerCode, "PACKETUP");
    assert.equal(runtimeDom.availability, "Available");
    assert.equal(runtimeDom.mode, "Mock Mode");
    assert.equal(runtimeDom.badge, "Mock Mode");
    assert.match(runtimeDom.readiness, /SUPPLIER_LIVE_ORDERS_ENABLED=false/);
    assert.equal(runtimeDom.balanceCalls, 0, "Balance Check must NEVER run automatically on page load");
    assert.equal(runtimeDom.balanceBtnDisabled, false);
    assert.equal(runtimeDom.syncBtnDisabled, false);
    assert.equal(runtimeDom.validateBtnDisabled, false);
    assert.equal(runtimeDom.tabsCount, 5, "Existing 5 Supplier tabs must remain intact");

    // 2. Manual Balance Check button
    await evaluate(`(() => { document.querySelector('#supplierBalanceCheckBtn').click(); return true; })()`);
    const balanceState = await waitFor(async () => {
      const state = await evaluate(`(() => ({
        text: document.querySelector('#supplierBalanceResult')?.textContent || '',
        calls: window.__fetchCalls.filter(c => c.url.includes('/balance')).length
      }))()`);
      return state.text.includes("USD") ? state : null;
    }, "balance check result");
    assert.equal(balanceState.calls, 1);
    assert.match(balanceState.text, /250\.00 USD/);
    assert.match(balanceState.text, /Mock Mode/);

    // 3. Catalog Sync requires confirmation: cancel first (no POST), then confirm (POST runs, supplier stays Disabled)
    await evaluate(`(() => {
      window.__nextConfirm = false;
      window.__confirmCalls = [];
      document.querySelector('#supplierSyncCatalogBtn').click();
      return true;
    })()`);
    await delay(250);
    const canceledSync = await evaluate(`(() => ({
      confirms: window.__confirmCalls,
      syncCalls: window.__fetchCalls.filter(c => c.url.includes('/sync-catalog')).length
    }))()`);
    assert.equal(canceledSync.confirms.length, 1);
    assert.match(canceledSync.confirms[0], /Catalog Sync/);
    assert.equal(canceledSync.syncCalls, 0, "Declined confirmation must NOT trigger Catalog Sync POST");

    await evaluate(`(() => {
      window.__nextConfirm = true;
      document.querySelector('#supplierSyncCatalogBtn').click();
      return true;
    })()`);
    const confirmedSync = await waitFor(async () => {
      const state = await evaluate(`(() => ({
        text: document.querySelector('#supplierSyncResult')?.textContent || '',
        syncCalls: window.__fetchCalls.filter(c => c.url.includes('/sync-catalog')).length
      }))()`);
      return state.text.includes("Catalog Sync Completed") ? state : null;
    }, "catalog sync completion");
    assert.equal(confirmedSync.syncCalls, 1);
    assert.match(confirmedSync.text, /Catalog Sync Completed/);
    assert.match(confirmedSync.text, /Games Upserted:/);
    assert.match(confirmedSync.text, /Disabled \(Unchanged\)/);
    const dbProvider = (await pool.query("SELECT enabled FROM supplier_providers WHERE id=$1", [packetupId])).rows[0];
    assert.equal(dbProvider.enabled, false, "Catalog sync must NOT automatically enable the supplier");

    // 4. Player ID Validation: empty warning, XSS-escaped result, and not_found state (no order created)
    await evaluate(`(() => {
      document.querySelector('#supplierValidateProductCode').value = '';
      document.querySelector('#supplierValidatePlayerId').value = '';
      document.querySelector('#supplierValidatePlayerBtn').click();
      return true;
    })()`);
    const emptyValText = await waitFor(async () => {
      const text = await evaluate(`document.querySelector('#supplierValidateResult')?.textContent || ''`);
      return text.includes("Product Code") ? text : null;
    }, "empty player validation warning");
    assert.match(emptyValText, /Product Code/);

    await evaluate(`(() => {
      document.querySelector('#supplierValidateProductCode').value = 'mlbb-86-global';
      document.querySelector('#supplierValidatePlayerId').value = '<img src=x onerror=alert(1)>';
      document.querySelector('#supplierValidateServerId').value = '1234';
      document.querySelector('#supplierValidatePlayerBtn').click();
      return true;
    })()`);
    const xssVal = await waitFor(async () => {
      const state = await evaluate(`(() => {
        const box = document.querySelector('#supplierValidateResult');
        return {
          text: box?.textContent || '',
          injectedImgCount: box ? box.querySelectorAll('img').length : -1
        };
      })()`);
      return state.text.includes("Validation Status:") ? state : null;
    }, "XSS-escaped player validation result");
    assert.equal(xssVal.injectedImgCount, 0, "Player validation output must escape HTML safely");
    assert.match(xssVal.text, /Validation Status:\s*valid/);
    assert.match(xssVal.text, /Mock Mode/);

    await evaluate(`(() => {
      document.querySelector('#supplierValidatePlayerId').value = 'INVALID_PLAYER';
      document.querySelector('#supplierValidatePlayerBtn').click();
      return true;
    })()`);
    const notFoundText = await waitFor(async () => {
      const text = await evaluate(`document.querySelector('#supplierValidateResult')?.textContent || ''`);
      return text.includes("not_found") ? text : null;
    }, "not_found player validation result");
    assert.match(notFoundText, /not_found/);

    const orderCountAfterValidate = Number((await pool.query("SELECT COUNT(*)::int AS c FROM orders")).rows[0].c);
    assert.equal(orderCountAfterValidate, initialOrderCount, "Player validation must NEVER create or submit an order");

    // 5. Error-state handling on Balance Check (simulated 502) and Live Mode blocking in UI
    await evaluate(`(() => {
      window.__fetchOverride = async (url) => {
        if (url.includes('/balance')) {
          return new Response(JSON.stringify({ error: 'Upstream timeout simulated' }), {
            status: 502,
            headers: { 'Content-Type': 'application/json' }
          });
        }
        return null;
      };
      document.querySelector('#supplierBalanceCheckBtn').click();
      return true;
    })()`);
    const balanceErr = await waitFor(async () => {
      const state = await evaluate(`(() => ({
        text: document.querySelector('#supplierBalanceResult')?.textContent || '',
        hasErrorClass: Boolean(document.querySelector('#supplierBalanceResult .supplier-action-result-error')),
        btnDisabled: document.querySelector('#supplierBalanceCheckBtn')?.disabled
      }))()`);
      return state.hasErrorClass ? state : null;
    }, "balance check error state");
    assert.equal(balanceErr.hasErrorClass, true);
    assert.match(balanceErr.text, /Upstream timeout simulated/);
    assert.equal(balanceErr.btnDisabled, false);

    // Simulate runtime returning mode: "live" -> all adapter controls must stay disabled!
    await evaluate(`(() => {
      window.__fetchOverride = async (url) => {
        if (url.includes('/runtime')) {
          return new Response(JSON.stringify({
            ok: true,
            supplier: { id: ${packetupId}, code: 'PACKETUP', name: 'PacketUP HUB', enabled: false },
            adapter: {
              providerCode: 'PACKETUP',
              providerName: 'PacketUP HUB',
              mode: 'live',
              hasApiKey: true,
              hasApiSecret: true,
              hasWebhookSecret: true,
              liveOrdersEnabled: false
            }
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return null;
      };
      openSupplierDetail(${packetupId});
      return true;
    })()`);
    const liveBlocked = await waitFor(async () => {
      const state = await evaluate(`(() => ({
        badge: document.querySelector('#supplierAdapterModeBadge')?.textContent || '',
        notice: document.querySelector('#supplierLiveBlockedNotice')?.textContent || '',
        balanceDisabled: document.querySelector('#supplierBalanceCheckBtn')?.disabled,
        syncDisabled: document.querySelector('#supplierSyncCatalogBtn')?.disabled,
        validateDisabled: document.querySelector('#supplierValidatePlayerBtn')?.disabled
      }))()`);
      return state.badge.includes("Live Mode") ? state : null;
    }, "live mode blocked notice");
    assert.match(liveBlocked.badge, /Live Mode \(Blocked in UI\)/);
    assert.match(liveBlocked.notice, /Live Mode actions are blocked/);
    assert.equal(liveBlocked.balanceDisabled, true);
    assert.equal(liveBlocked.syncDisabled, true);
    assert.equal(liveBlocked.validateDisabled, true);

    // Clear fetch override before Orders page tests.
    await evaluate(`(() => { window.__fetchOverride = null; return true; })()`);

    // 6. Orders page: Unknown distinct styling + manual Poll Status (never converts Unknown to Completed) + error state on missing supplier_order_id
    await evaluate(`(() => {
      document.querySelector('[data-admin-action="page"][data-admin-value="orders"]').click();
      return true;
    })()`);
    await waitFor(
      async () => evaluate(`document.querySelector('#orderProcessingCount')?.textContent === '1'`),
      "Orders page loaded with 1 Processing order"
    );
    await evaluate(`(() => {
      document.querySelector('[data-admin-action="orders-filter"][data-admin-value="Processing"]').click();
      return true;
    })()`);

    const unknownCard = await waitFor(async () => {
      const state = await evaluate(`(() => {
        const card = document.querySelector('.supplier-attempt-card[data-attempt-id="${unknownAttemptId}"]');
        return {
          exists: Boolean(card),
          hasUnknownClass: Boolean(card && card.classList.contains('supplier-attempt-unknown')),
          hasUnknownBadge: Boolean(card && card.querySelector('.supplier-status-badge-unknown')),
          hasPollBtn: Boolean(card && card.querySelector('[data-admin-action="poll-supplier-attempt"]'))
        };
      })()`);
      return state.exists ? state : null;
    }, "Unknown attempt card on Orders page");
    assert.deepEqual(unknownCard, {
      exists: true,
      hasUnknownClass: true,
      hasUnknownBadge: true,
      hasPollBtn: true
    });

    // Click Poll Status on Unknown attempt -> stays Unknown (never Completed)
    await evaluate(`(() => {
      const btn = document.querySelector('[data-admin-action="poll-supplier-attempt"][data-admin-attempt-id="${unknownAttemptId}"]');
      btn.click();
      return true;
    })()`);
    const pollUnknown = await waitFor(async () => {
      const text = await evaluate(`document.querySelector('#supplierPollResult_${orderId}_${unknownAttemptId}')?.textContent || ''`);
      return text.includes("Unknown") ? text : null;
    }, "Unknown attempt poll result");
    assert.match(pollUnknown, /Unknown/);
    const dbUnknownStatus = (await pool.query("SELECT status FROM supplier_orders WHERE id=$1", [unknownAttemptId])).rows[0].status;
    assert.equal(dbUnknownStatus, "Unknown", "Polling an Unknown attempt must NEVER auto-convert it to Completed");

    // Click Poll Status on attempt with NULL supplier_order_id -> clean 409 error state in DOM
    await evaluate(`(() => {
      const btn = document.querySelector('[data-admin-action="poll-supplier-attempt"][data-admin-attempt-id="${missingIdAttemptId}"]');
      btn.click();
      return true;
    })()`);
    const pollErr = await waitFor(async () => {
      const state = await evaluate(`(() => ({
        text: document.querySelector('#supplierPollResult_${orderId}_${missingIdAttemptId}')?.textContent || '',
        hasErrClass: Boolean(document.querySelector('#supplierPollResult_${orderId}_${missingIdAttemptId} .supplier-action-result-error'))
      }))()`);
      return state.hasErrClass ? state : null;
    }, "missing supplier_order_id poll error");
    assert.equal(pollErr.hasErrClass, true);
    assert.match(pollErr.text, /Poll Error:/);

    // 7. Zero customer wallet mutation & zero CSP violations!
    const walletAfter = (await pool.query("SELECT balance FROM wallets WHERE customer_id=$1", [customerId])).rows[0];
    assert.equal(Number(walletAfter.balance), 75000, "Customer wallet balance must remain untouched");
    const txCount = Number((await pool.query("SELECT COUNT(*)::int AS c FROM wallet_transactions WHERE customer_id=$1", [customerId])).rows[0].c);
    assert.equal(txCount, 0, "Zero wallet transactions must be created");

    const violations = await evaluate("window.__cspViolations");
    assert.deepEqual(violations, [], `Supplier Admin UI emitted browser CSP violations: ${JSON.stringify(violations)}`);
    await delay(300);
    assert.deepEqual(cspReports, [], `Server received unexpected /api/csp-report entries: ${JSON.stringify(cspReports)}`);
  } finally {
    if (socket) try { socket.close(); } catch (_) {}
    if (chrome && chrome.exitCode === null) {
      chrome.kill("SIGTERM");
      await delay(300);
      if (chrome.exitCode === null) chrome.kill("SIGKILL");
    }
    if (server.exitCode === null) {
      server.kill("SIGTERM");
      await delay(400);
      if (server.exitCode === null) server.kill("SIGKILL");
    }
    await pool.end().catch(() => {});
    await isolatedDb.cleanup();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
