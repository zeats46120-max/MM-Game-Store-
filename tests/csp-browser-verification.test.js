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

test("browser-level CSP Report-Only verification: admin salesChart CSSOM height and customer page emit zero violations under style-src-attr 'none'", {
  skip: (!process.env.DATABASE_URL && "DATABASE_URL is required") ||
        (!CHROMIUM && !REQUIRE_CHROMIUM && "Chromium binary is not installed in this environment")
}, async () => {
  assert.ok(CHROMIUM, "Chromium is required when REQUIRE_CHROMIUM=1");
  const port = await getFreePort();
  const debugPort = await getFreePort();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mmgs-csp-browser-"));
  const password = "csp-browser-synthetic-password";
  const hash = await bcrypt.hash(password, 4);
  const cspReports = [];

  const server = spawn(process.execPath, ["server.pg.js"], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      NODE_ENV: "test",
      DATABASE_URL: process.env.DATABASE_URL,
      SESSION_SECRET: "csp-browser-verification-session-secret-123456",
      ADMIN_USERNAME: "Amiga",
      ADMIN_PASSWORD_HASH: hash,
      PROOF_STORAGE_DRIVER: "local",
      CSP_REPORT_ONLY: "true"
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
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });

  try {
    for (let i = 0; i < 150 && !serverLogs.includes("MM GAME STORE PostgreSQL server ready"); i++) {
      if (server.exitCode !== null) throw new Error("Server exited early: " + serverLogs);
      await delay(200);
    }
    assert.ok(serverLogs.includes("MM GAME STORE PostgreSQL server ready"), "Server did not start in time");

    // Seed three completed orders across distinct days so #salesChart renders multiple bars.
    await pool.query(`
      INSERT INTO orders (game_name, package_name, price, player_id, payment, status, created_at) VALUES
        ('Mobile Legends', '86 Diamonds', 12000, 'csp_p1', 'Wallet', 'Completed', NOW() - INTERVAL '2 days'),
        ('PUBG Mobile', '325 UC', 25000, 'csp_p2', 'Wallet', 'Completed', NOW() - INTERVAL '1 day'),
        ('Free Fire', '100 Diamonds', 50000, 'csp_p3', 'Wallet', 'Completed', NOW())
    `);

    // Confirm the server emits Content-Security-Policy-Report-Only with style-src-attr 'none'.
    const adminHead = await fetch(`http://127.0.0.1:${port}/admin`);
    const cspHeader = adminHead.headers.get("content-security-policy-report-only") || "";
    assert.ok(cspHeader.includes("style-src-attr 'none'"), `Expected style-src-attr 'none' in CSP header, got: ${cspHeader}`);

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
      const timer = setTimeout(() => { waiters.delete(id); reject(new Error("CDP timeout: " + method)); }, 15000);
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
        document.addEventListener("securitypolicyviolation", event => {
          window.__cspViolations.push({
            effectiveDirective: event.effectiveDirective,
            violatedDirective: event.violatedDirective,
            blockedURI: event.blockedURI,
            disposition: event.disposition
          });
        });
      `
    });

    // 1. Verify customer storefront page under CSP_REPORT_ONLY=true.
    await cdp("Page.navigate", { url: `http://127.0.0.1:${port}/` });
    await delay(1000);
    const customerViolations = await evaluate("window.__cspViolations");
    assert.deepEqual(customerViolations, [], `Customer page emitted CSP violations: ${JSON.stringify(customerViolations)}`);

    // 1a. Exercise the real customer registration UI, authenticated profile, and wallet navigation.
    await evaluate(`(() => {
      document.querySelector('#showRegister').click();
      const form = document.querySelector('#registerForm');
      form.elements.username.value = 'csp_browser_customer';
      form.elements.email.value = 'csp-browser-customer@example.invalid';
      form.elements.password.value = 'CspBrowserPassword123!';
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      return true;
    })()`);
    let customerState = null;
    for (let i = 0; i < 50; i++) {
      await delay(200);
      customerState = await evaluate(`(() => ({
        memberVisible: getComputedStyle(document.querySelector('#accountMember')).display !== 'none',
        welcome: document.querySelector('#accountWelcome')?.textContent || '',
        message: document.querySelector('#accountMessage')?.textContent || '',
        violations: window.__cspViolations
      }))()`);
      if (customerState.memberVisible) break;
    }
    assert.ok(customerState?.memberVisible, `Customer registration did not complete: ${JSON.stringify(customerState)}`);
    assert.match(customerState.welcome, /csp_browser_customer/);
    assert.deepEqual(customerState.violations, [], `Customer registration emitted CSP violations: ${JSON.stringify(customerState.violations)}`);

    await evaluate("document.querySelector('#bottomNavigation [data-page=wallet]').click()");
    await delay(700);
    const walletState = await evaluate(`(() => ({
      walletVisible: !document.querySelector('#walletSection').classList.contains('app-hidden'),
      balanceText: document.querySelector('#walletBalance')?.textContent || '',
      violations: window.__cspViolations
    }))()`);
    assert.ok(walletState.walletVisible, "Customer Wallet navigation did not reveal the wallet section");
    assert.notEqual(walletState.balanceText, 'မရရှိနိုင်ပါ', "Customer wallet API data did not load");
    assert.deepEqual(walletState.violations, [], `Customer Wallet emitted CSP violations: ${JSON.stringify(walletState.violations)}`);

    // Exercise customer drawer navigation and check narrow mobile viewport overflow.
    await evaluate("document.querySelector('#menuToggle').click()");
    const menuOpen = await evaluate(`(() => ({
      ariaHidden: document.querySelector('#sideMenu').getAttribute('aria-hidden'),
      backdropHidden: document.querySelector('#menuBackdrop').hidden
    }))()`);
    assert.equal(menuOpen.ariaHidden, "false");
    assert.equal(menuOpen.backdropHidden, false);
    await evaluate("document.querySelector('#menuClose').click()");
    const menuClosed = await evaluate(`(() => ({
      ariaHidden: document.querySelector('#sideMenu').getAttribute('aria-hidden'),
      backdropHidden: document.querySelector('#menuBackdrop').hidden
    }))()`);
    assert.equal(menuClosed.ariaHidden, "true");
    assert.equal(menuClosed.backdropHidden, true);
    await evaluate("document.querySelector('#bottomNavigation [data-page=games]').click()");
    await delay(300);
    await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    const customerViewport = await evaluate(`(() => ({
      width: window.innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
      gameCatalogVisible: getComputedStyle(document.querySelector('#gameCatalogSection')).display !== 'none'
    }))()`);
    assert.equal(customerViewport.gameCatalogVisible, true);
    assert.ok(customerViewport.scrollWidth <= customerViewport.width, `Customer page overflows mobile viewport: ${JSON.stringify(customerViewport)}`);

    // 2. Verify admin page + login + #salesChart CSSOM height assignment under style-src-attr 'none'.
    await cdp("Page.navigate", { url: `http://127.0.0.1:${port}/admin` });
    await delay(900);
    await evaluate(`(() => {
      document.querySelector('#login input[name="password"]').value = ${JSON.stringify(password)};
      document.querySelector('#login').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      return true;
    })()`);

    let chartState = null;
    for (let i = 0; i < 40; i++) {
      await delay(200);
      chartState = await evaluate(`(() => {
        const panel = document.querySelector('#panel');
        const bars = [...document.querySelectorAll('#salesChart .sales-chart-bar')];
        return {
          loggedIn: panel && !panel.classList.contains('hidden'),
          barCount: bars.length,
          bars: bars.map(b => ({
            dataBarHeight: Number(b.dataset.barHeight),
            inlineHeight: b.style.height,
            computedHeight: getComputedStyle(b).height
          })),
          violations: window.__cspViolations
        };
      })()`);
      if (chartState && chartState.loggedIn && chartState.barCount >= 3) break;
    }

    assert.ok(chartState && chartState.loggedIn, "Admin login did not complete");
    assert.ok(chartState.barCount >= 3, `Expected at least 3 rendered salesChart bars, got ${chartState.barCount}`);
    for (const bar of chartState.bars) {
      assert.equal(bar.inlineHeight, `${bar.dataBarHeight}px`, "CSSOM bar.style.height must match data-bar-height");
      assert.equal(bar.computedHeight, `${bar.dataBarHeight}px`, "Computed bar height must match CSSOM assignment");
    }
    assert.ok(chartState.bars.some(b => b.dataBarHeight === 130), "Highest sales bar should scale to 130px");
    assert.deepEqual(chartState.violations, [], `Admin salesChart emitted browser CSP violations: ${JSON.stringify(chartState.violations)}`);

    // 3. Exercise read-only Admin navigation and Owner Control Center tabs.
    for (const [page, panelId] of [
      ["wallet", "walletPage"],
      ["customers", "customersPage"],
      ["orders", "ordersPage"],
      ["reports", "reportsPage"],
      ["owner-control", "ownerControlPage"]
    ]) {
      await evaluate(`document.querySelector('[data-admin-action="page"][data-admin-value="${page}"]').click()`);
      await delay(250);
      const visible = await evaluate(`!document.querySelector('#${panelId}').classList.contains('hidden')`);
      assert.equal(visible, true, `Admin navigation failed to show ${panelId}`);
    }
    for (const tab of ["approvals", "history", "security", "overview"]) {
      await evaluate(`document.querySelector('[data-admin-action="owner-tab"][data-admin-value="${tab}"]').click()`);
      const tabVisible = await evaluate(`!document.querySelector('#ownerTab${tab[0].toUpperCase()+tab.slice(1)}').classList.contains('hidden')`);
      assert.equal(tabVisible, true, `Owner Control Center ${tab} tab did not open`);
    }
    const adminViolations = await evaluate("window.__cspViolations");
    assert.deepEqual(adminViolations, [], `Admin navigation emitted CSP violations: ${JSON.stringify(adminViolations)}`);
    await evaluate(`document.querySelector('[data-admin-action="page"][data-admin-value="dashboard"]').click()`);
    await delay(250);
    await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    const adminViewport = await evaluate(`(() => ({
      width: window.innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
      panelVisible: !document.querySelector('#panel').classList.contains('hidden')
    }))()`);
    assert.equal(adminViewport.panelVisible, true);
    assert.ok(adminViewport.scrollWidth <= adminViewport.width, `Admin page overflows mobile viewport: ${JSON.stringify(adminViewport)}`);

    // Allow any asynchronous report-uri POSTs to flush and confirm zero server-side CSP reports.
    await delay(400);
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
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
