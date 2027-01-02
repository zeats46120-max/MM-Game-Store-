"use strict";

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const bcrypt = require("bcryptjs");
const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const { chromium } = require("playwright");
const net = require("node:net");
const { Pool } = require("pg");

let port;
let base;
const adminUsername = "Amiga";
const adminPassword = "ci-only-browser-admin-password";
const runId = crypto.randomBytes(6).toString("hex");
const reportDir = process.env.MMGS_AUDIT_REPORT_DIR || "test-results/mmgs-audit";
const report = { suite: "MMGS automated browser audit", target: "isolated CI database", startedAt: new Date().toISOString(), checks: [], errors: [], screenshots: [] };
let child;
let output = "";
let browser;
let page;
const db = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 2,
  connectionTimeoutMillis: 5000,
  query_timeout: 10000,
  statement_timeout: 10000,
  application_name: "mmgs-ci-browser-smoke",
  options: "-c lock_timeout=5s"
});
db.on("error", error => {
  console.error("BROWSER DB POOL ERROR: " + error.message);
});
let auditGameId;
let auditPackageId;

async function findFreePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const selected = server.address().port;
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return selected;
}

function check(name, details = {}) {
  report.checks.push({ name, status: "passed", ...details });
  console.log("AUDIT PASS: " + name);
}
async function capture(name) {
  if (!page) return;
  await fs.mkdir(reportDir, { recursive: true });
  const file = path.join(reportDir, name + ".png");
  await page.screenshot({ path: file, fullPage: true }).catch(() => {});
  report.screenshots.push(file);
}
async function waitForServer() {
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error("Application exited before browser tests: " + child.exitCode + "\n" + output);
    try {
      const response = await fetch(base + "/health", { signal: AbortSignal.timeout(1500) });
      if (response.ok) return;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 300));
  }
  throw new Error("Application did not become healthy within 60 seconds.\n" + output);
}

async function launchBrowserPage() {
  const args = [
    "--no-sandbox",
    "--disable-gpu",
    "--disable-gpu-sandbox",
    "--disable-dev-shm-usage",
    "--disable-crashpad-for-testing",
    "--disable-background-networking",
    "--disable-extensions"
  ];
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt++) {
    let candidate;
    try {
      candidate = await chromium.launch({ headless: true, timeout: 45000, dumpio: true, args });
      candidate.on("disconnected", () => {
        console.error("BROWSER DIAGNOSTIC: Chromium disconnected (launch attempt " + attempt + ")");
      });
      const candidatePage = await candidate.newPage({ viewport: { width: 1280, height: 800 } });
      browser = candidate;
      console.log("BROWSER DIAGNOSTIC: page created on launch attempt " + attempt);
      return candidatePage;
    } catch (error) {
      lastError = error;
      if (candidate) await candidate.close().catch(() => {});
      console.warn("BROWSER DIAGNOSTIC: launch/page attempt " + attempt + " failed: " + error.message);
      if (attempt < 3) await new Promise(resolve => setTimeout(resolve, attempt * 1500));
    }
  }
  throw lastError || new Error("Unable to create browser page after three attempts");
}

(async () => {
  const pageErrors = [];
  const failedRequests = [];
  try {
    assert.ok(process.env.DATABASE_URL, "Isolated TEST_DATABASE_URL is required");
    const dbUrl = new URL(process.env.DATABASE_URL);
    assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(dbUrl.hostname), "Refusing non-local test database");
    assert.equal(decodeURIComponent(dbUrl.pathname.replace(/^\//, "")), "customer_order_privacy_test",
      "Refusing to seed anything except the disposable CI database");
    console.log("BROWSER DB: connection probe started");
    await db.query("SELECT 1");
    console.log("BROWSER DB: connection probe passed");
    console.log("BROWSER DB: ensure games.name column started");
    await db.query("ALTER TABLE games ADD COLUMN IF NOT EXISTS name TEXT");
    console.log("BROWSER DB: ensure games.name column passed");
    console.log("BROWSER DB: insert synthetic audit game started");
    const game = await db.query(
      "INSERT INTO games(name,active) VALUES($1,1) RETURNING id",
      ["CI Audit Game " + runId]
    );
    auditGameId = game.rows[0].id;
    console.log("BROWSER DB: insert synthetic audit game passed");
    console.log("BROWSER DB: insert synthetic audit package started");
    const pkg = await db.query(
      "INSERT INTO packages(game_id,title,price,active) VALUES($1,$2,1000,1) RETURNING id",
      [auditGameId, "CI Test Package 1000"]
    );
    auditPackageId = pkg.rows[0].id;
    console.log("BROWSER DB: insert synthetic audit package passed");
    await fs.mkdir(reportDir, { recursive: true });
    const passwordHash = await bcrypt.hash(adminPassword, 4);
    let serverReady = false;
    for (let attempt = 1; attempt <= 4; attempt++) {
      port = await findFreePort();
      base = `http://127.0.0.1:${port}`;
      output = "";
      child = spawn(process.execPath, ["server.pg.js"], {
        env: {
          ...process.env,
          MMGS_CSP_ENFORCE: "true",
          PORT: String(port),
          NODE_ENV: "test",
          SESSION_SECRET: "ci-only-browser-session-secret",
          ADMIN_USERNAME: adminUsername,
          ADMIN_PASSWORD_HASH: passwordHash,
          PROOF_STORAGE_DRIVER: "local"
        },
        stdio: ["ignore", "pipe", "pipe"]
      });
      child.stdout.on("data", chunk => output = (output + chunk.toString()).slice(-12000));
      child.stderr.on("data", chunk => output = (output + chunk.toString()).slice(-12000));
      try {
        await waitForServer();
        serverReady = true;
        console.log("BROWSER DIAGNOSTIC: application selected isolated port " + port);
        break;
      } catch (error) {
        if (!/EADDRINUSE/.test(output) || attempt === 4) throw error;
        if (child && child.exitCode === null) {
          await new Promise(resolve => {
            const timer = setTimeout(() => {
              if (child.exitCode === null) child.kill("SIGKILL");
              resolve();
            }, 1500);
            child.once("exit", () => { clearTimeout(timer); resolve(); });
            child.kill("SIGTERM");
          });
        }
        console.warn("BROWSER DIAGNOSTIC: selected port was occupied; retrying with a new port");
      }
    }
    assert.ok(serverReady, "Application should start on an isolated ephemeral port");
    check("isolated application starts with disposable PostgreSQL");

    console.log("BROWSER DIAGNOSTIC: launching headless Chromium (45s limit, up to 3 page-creation attempts)");
    page = await launchBrowserPage();
    await page.exposeFunction("recordPolicyViolation", directive => pageErrors.push("CSP " + directive));
    await page.addInitScript(() => document.addEventListener("securitypolicyviolation", event => {
      window.recordPolicyViolation(event.effectiveDirective);
    }));
    page.on("pageerror", error => pageErrors.push(error.message));
    page.on("requestfailed", request => failedRequests.push({ url: request.url(), error: request.failure()?.errorText }));
    const supplierMutationRequests = [];
    page.on("request", request => {
      if (request.url().includes("/api/admin/suppliers/") && request.method() !== "GET") {
        supplierMutationRequests.push({ method: request.method(), url: request.url() });
      }
    });
    page.setDefaultTimeout(10000);

    console.log("BROWSER DIAGNOSTIC: opening customer storefront");
    let response = await page.goto(base + "/", { waitUntil: "domcontentloaded", timeout: 30000 });
    assert.match(response.headers()["content-security-policy"] || "", /script-src 'self'/);
    assert.equal(response.headers()["content-security-policy-report-only"], undefined);
    console.log("BROWSER DIAGNOSTIC: customer storefront navigation completed");
    assert.equal(response.status(), 200);
    assert.match(await page.title(), /MM GAME STORE/i);
    await page.locator("#accountSection").waitFor({ state: "attached" });
    const fontFaces = await page.evaluate(async () =>
      (await document.fonts.load('16px "MMGS Myanmar"', 'မြန်မာ')).length);
    assert.ok(fontFaces > 0, "Bundled Myanmar font must load");
    assert.equal(await page.locator("#bottomNavigation button svg").count(), 5);
    // Verify the actual home hero and full customer page at common phone,
    // tablet and desktop widths before changing the route via the hero CTA.
    const customerViewportWidths = [320, 360, 375, 390, 414, 520, 640, 768, 1024, 1280, 1440];
    for (const width of customerViewportWidths) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const layout = await page.evaluate(() => ({
        viewport: innerWidth,
        documentWidth: document.documentElement.scrollWidth,
        bodyWidth: document.body.scrollWidth,
        heroVisible: !!document.querySelector(".hero-inner") &&
          getComputedStyle(document.querySelector(".hero-inner")).display !== "none",
        heroCopyWidth: Math.round(document.querySelector(".hero-copy")?.getBoundingClientRect().width || 0),
        heroArtWidth: Math.round(document.querySelector(".hero-art")?.getBoundingClientRect().width || 0),
        overflowElements: Array.from(document.querySelectorAll("body *"))
          .map(element => {
            const rect = element.getBoundingClientRect();
            const style = getComputedStyle(element);
            return {
              tag: element.tagName,
              id: element.id,
              className: typeof element.className === "string" ? element.className : "",
              left: Math.round(rect.left * 100) / 100,
              right: Math.round(rect.right * 100) / 100,
              width: Math.round(rect.width * 100) / 100,
              scrollWidth: element.scrollWidth,
              clientWidth: element.clientWidth,
              overflowX: style.overflowX,
              position: style.position
            };
          })
          .filter(item => item.right > innerWidth + 1 ||
            (item.scrollWidth > item.clientWidth + 1 && item.overflowX !== "auto" && item.overflowX !== "scroll"))
          .slice(0, 30)
      }));
      assert.ok(layout.heroVisible, "Customer hero must remain visible at " + width + "px");
      assert.ok(layout.heroCopyWidth > 0 && layout.heroArtWidth > 0,
        "Customer hero copy and artwork must both remain visible at " + width + "px: " + JSON.stringify(layout));
      assert.ok(layout.documentWidth <= layout.viewport + 1,
        "Customer storefront must not overflow " + width + "px viewport: " + JSON.stringify(layout));
      check("customer storefront responsive layout at " + width + "px", layout);
    }
    await page.setViewportSize({ width: 1280, height: 800 });
    // Exercise the visible storefront CTA; verify its navigation state before catalog assertions.
    await page.locator("#heroExploreGames").click();
    await page.waitForURL(/#games$/);
    await page.locator("#gameCatalogSection").waitFor({ state: "visible" });
    await page.locator("#games").waitFor({ state: "attached" });
    // The disposable CI database may intentionally contain no catalog rows.
    // Wait until loadCatalog replaces its initial loading placeholder, then
    // validate either populated cards or the legitimate empty-catalog state.
    await page.waitForFunction(() => {
      const el = document.querySelector("#games");
      return !!el && !el.innerText.includes("Loading games");
    });
    const catalog = await page.evaluate(async () => {
      const response = await fetch("/api/catalog");
      if (!response.ok) throw new Error("Catalog API returned HTTP " + response.status);
      const data = await response.json();
      return { games: Array.isArray(data.games) ? data.games.length : -1,
        packages: Array.isArray(data.packages) ? data.packages.length : -1,
        renderedGames: document.querySelectorAll("#games .game").length,
        errorText: document.querySelector("#games")?.innerText || "" };
    });
    assert.ok(catalog.games >= 0 && catalog.packages >= 0, "Catalog API must return games and packages arrays");
    assert.equal(catalog.renderedGames, catalog.games, "Visible catalog cards must match the API game count");
    if (catalog.games > 0) {
      await page.locator("#games .game").first().waitFor({ state: "visible" });
    } else {
      assert.equal(catalog.errorText.trim(), "", "An empty catalog must not be shown as a load error");
    }
    check("customer storefront navigation and catalog render", { catalogGames: catalog.games, catalogPackages: catalog.packages });
    await page.setViewportSize({ width: 360, height: 780 });
    await page.reload({ waitUntil: "domcontentloaded" });
    const mobileOverflow = await page.evaluate(() => {
      const offenders = [...document.querySelectorAll("body *")].map(el => {
        const rect = el.getBoundingClientRect();
        const css = getComputedStyle(el);
        return {
          tag: el.tagName, id: el.id, className: String(el.className || "").slice(0, 120),
          left: Math.round(rect.left * 100) / 100, right: Math.round(rect.right * 100) / 100,
          width: Math.round(rect.width * 100) / 100, position: css.position,
          overflowX: css.overflowX
        };
      }).filter(el => el.width > 0 && (el.left < -1 || el.right > innerWidth + 1))
        .sort((a, b) => b.right - a.right).slice(0, 25);
      return {
        viewportWidth: innerWidth,
        documentWidth: document.documentElement.scrollWidth,
        bodyWidth: document.body.scrollWidth,
        offenders
      };
    });
    console.log("LOCAL MOBILE OVERFLOW DETAILS: " + JSON.stringify(mobileOverflow));
    assert.equal(mobileOverflow.documentWidth > mobileOverflow.viewportWidth + 1, false,
      "Customer storefront must not overflow 360px viewport: " + JSON.stringify(mobileOverflow));
    check("customer storefront has no horizontal overflow at 360px");

    // Reload returns to the home page, where the account panel is intentionally hidden.
    // Navigate through the real mobile menu before exercising registration.
    await page.locator("#menuToggle").click();
    await page.locator('[data-menu-page="account"]').click();
    await page.locator("#accountSection").waitFor({ state: "visible" });
    await page.locator("#accountGuest").waitFor({ state: "visible" });

    const email = "audit-" + runId + "@example.invalid";
    const username = "audit_" + runId;
    await page.locator("#showRegister").click();
    await page.locator("#registerForm").locator('[name="username"]').fill(username);
    await page.locator("#registerForm").locator('[name="email"]').fill(email);
    await page.locator("#registerForm").locator('[name="password"]').fill("ci-only-customer-password");
    await page.locator("#registerForm button[type=submit]").click();
    await page.locator("#accountMember").waitFor({ state: "visible" });
    await page.locator("#accountWelcome").waitFor({ state: "visible" });
    assert.match(await page.locator("#accountWelcome").innerText(), new RegExp(username));
    await page.locator("#walletBalance").waitFor({ state: "visible" });
    await page.locator("#logoutBtn").click();
    await page.locator("#accountGuest").waitFor({ state: "visible" });
    await page.locator("#showLogin").click();
    await page.locator("#loginForm").locator('[name="email"]').fill(email);
    await page.locator("#loginForm").locator('[name="password"]').fill("ci-only-customer-password");
    await page.locator("#loginForm button[type=submit]").click();
    await page.locator("#accountMember").waitFor({ state: "visible" });
    const customerRow = await db.query("SELECT id FROM customers WHERE email=$1", [email]);
    assert.equal(customerRow.rowCount, 1, "Synthetic browser customer must exist in disposable DB");
    await db.query(
      "INSERT INTO wallets(customer_id,balance) VALUES($1,50000) ON CONFLICT(customer_id) DO UPDATE SET balance=EXCLUDED.balance",
      [customerRow.rows[0].id]
    );

    // Exercise customer wallet UI without submitting any real-money action.
    await page.locator('#bottomNavigation [data-page="wallet"]').click();
    await page.locator("#walletSection").waitFor({ state: "visible" });
    for(const view of ["deposit","withdraw","activity"]){
      await page.locator('[data-wallet-view="'+view+'"]').click();
      const section=page.locator('.wallet-view:visible');
      await section.waitFor({state:"visible"});
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),view+" overflow");
      if(view==="deposit"){
        await page.locator('[data-wallet-amount="10000"]').click();
        assert.equal(await page.locator('#walletDepositForm [name="amount"]').inputValue(),"10000");
      }
      if(view==="withdraw"){
        await page.locator('#walletWithdrawalForm [name="amount"]').fill("10000");
        assert.match((await page.locator('#withdrawalSummary').innerText()).replaceAll(",",""),/10500/);
      }
      await section.locator('[data-wallet-view="home"]').click();
    }
    check("wallet navigation, amount and fee preview");
    await page.locator('#bottomNavigation [data-page="account"]').click();
    await page.locator("#accountSection").waitFor({ state: "visible" });
    await page.locator("#myOrders").waitFor({ state: "visible" });
    await page.locator("#refreshOrders").click();
    check("customer account order history panel and refresh control render");
    await page.locator('#bottomNavigation [data-page="refer"]').click();
    await page.locator("#referSection").waitFor({ state: "visible" });
    check("customer referral and rankings page renders");

    // End-to-end package purchase against the disposable database and a synthetic wallet balance.
    await page.locator('#bottomNavigation [data-page="games"]').click();
    await page.locator("#gameCatalogSection").waitFor({ state: "visible" });
    const auditGameCard = page.locator('#games .game[data-id="' + auditGameId + '"]');
    await auditGameCard.waitFor({ state: "visible" });
    await auditGameCard.click();
    await page.locator("#gameDetailSection").waitFor({ state: "visible" });
    await page.locator('.package-card[data-package-id="' + auditPackageId + '"]').click();
    assert.equal(await page.locator("#packageSelect").inputValue(), String(auditPackageId));
    await page.locator("#playerIdInput").fill("CI-PLAYER-" + runId);
    await page.locator("#submitBtn").click();
    // The success message may be hidden by subsequent UI refreshes; verify its text, then assert the persisted order and wallet transaction below.
    await page.waitForFunction(() => document.querySelector("#message")?.textContent.includes("အောင်မြင်"));
    const purchaseState = await db.query(
      "SELECT o.id,o.price,o.status,w.balance FROM orders o JOIN wallets w ON w.customer_id=o.customer_id WHERE o.customer_id=$1 AND o.player_id=$2 ORDER BY o.id DESC LIMIT 1",
      [customerRow.rows[0].id, "CI-PLAYER-" + runId]
    );
    assert.equal(purchaseState.rowCount, 1, "Successful browser purchase must create one order");
    assert.equal(Number(purchaseState.rows[0].price), 1000);
    assert.equal(purchaseState.rows[0].status, "Pending");
    assert.equal(Number(purchaseState.rows[0].balance), 49000, "Purchase must debit the synthetic wallet by package price");
    const purchaseTx = await db.query(
      "SELECT transaction_type,amount FROM wallet_transactions WHERE customer_id=$1 AND reference_id=$2",
      [customerRow.rows[0].id, String(purchaseState.rows[0].id)]
    );
    assert.deepEqual(purchaseTx.rows.map(x => [x.transaction_type, Number(x.amount)]), [["PURCHASE", 1000]]);
    check("customer package selection and wallet purchase create pending order and debit synthetic balance exactly once");
    await capture("customer-purchase-complete");

    check("customer register, authenticated account, wallet view, logout and login workflows");
    await capture("customer-authenticated");

    response = await page.goto(base + "/admin.html", { waitUntil: "domcontentloaded", timeout: 30000 });
    assert.match(response.headers()["content-security-policy"] || "", /script-src 'self'/);
    assert.equal(response.headers()["content-security-policy-report-only"], undefined);
    assert.equal(response.status(), 200);
    assert.ok(await page.locator("#login").isVisible());
    check("admin login page renders");
    await page.setViewportSize({ width: 360, height: 780 });
    await page.reload({ waitUntil: "domcontentloaded" });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false);
    check("admin login has no horizontal overflow at 360px");

    await page.locator('#login [name="username"]').fill(adminUsername);
    await page.locator('#login [name="password"]').fill(adminPassword);
    await page.locator("#login button").click();
    await page.locator("#panel").waitFor({ state: "visible" });
    await page.locator("#dashboardPage").waitFor({ state: "visible" });
    check("admin authentication and dashboard render");
    // Exercise the authenticated admin shell at mobile, tablet and desktop widths.
    for (const width of [320, 360, 390, 520, 768, 1024, 1280, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const layout = await page.evaluate(() => ({
        viewport: innerWidth,
        documentWidth: document.documentElement.scrollWidth,
        bodyWidth: document.body.scrollWidth,
        panelVisible: !!document.querySelector("#panel") &&
          getComputedStyle(document.querySelector("#panel")).display !== "none"
      }));
      assert.ok(layout.panelVisible, "Admin panel must remain visible at " + width + "px");
      assert.ok(layout.documentWidth <= layout.viewport + 1,
        "Admin dashboard must not overflow " + width + "px viewport: " + JSON.stringify(layout));
      check("admin dashboard responsive layout at " + width + "px", layout);
    }
    await page.setViewportSize({ width: 1280, height: 800 });
    await capture("admin-dashboard");

    assert.deepEqual(supplierMutationRequests,[]);
    assert.deepEqual(pageErrors, [], "Browser pages must not emit uncaught JavaScript errors");
    check("no uncaught browser JavaScript exceptions");
    const appFailures = failedRequests.filter(x => new URL(x.url).origin === base);
    assert.deepEqual(appFailures, [], "Application requests must not fail in the browser");
    check("no failed same-origin browser requests");
  } catch (error) {
    report.errors.push({ message: error.message, stack: error.stack });
    await capture("failure");
    process.stderr.write(output);
    process.stderr.write((error && error.stack) || String(error));
    process.exitCode = 1;
  } finally {
    if (browser) await browser.close().catch(() => {});
    await db.end().catch(() => {});
    if (child && child.exitCode === null) {
      child.kill("SIGTERM");
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 3000);
        child.once("exit", () => { clearTimeout(timer); resolve(); });
      });
      if (child.exitCode === null) child.kill("SIGKILL");
    }
    report.finishedAt = new Date().toISOString();
    report.status = report.errors.length ? "failed" : "passed";
    report.checkCount = report.checks.length;
    await fs.mkdir(reportDir, { recursive: true });
    await fs.writeFile(path.join(reportDir, "report.json"), JSON.stringify(report, null, 2));
    console.log("MMGS AUTOMATED CUSTOMER + ADMIN BROWSER AUDIT: " + report.status.toUpperCase());
    console.log("Audit report: " + path.join(reportDir, "report.json"));
  }
})();
