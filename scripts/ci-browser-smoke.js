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
    await page.locator("#walletDepositForm").waitFor({ state: "visible" });
    await page.locator("#walletWithdrawForm").waitFor({ state: "visible" });
    const walletFormRules = await page.evaluate(() => {
      const deposit = document.querySelector("#walletDepositForm [name=amount]");
      const withdraw = document.querySelector("#walletWithdrawForm [name=amount]");
      return {
        depositMin: deposit?.min, depositMax: deposit?.max, depositRequired: deposit?.required,
        withdrawMin: withdraw?.min, withdrawMax: withdraw?.max, withdrawRequired: withdraw?.required,
        paymentRequired: [...document.querySelectorAll("#walletDepositForm [name=payment]")].every(x => x.required)
      };
    });
    assert.deepEqual(walletFormRules, {
      depositMin: "5000", depositMax: "1000000", depositRequired: true,
      withdrawMin: "5000", withdrawMax: "1000000", withdrawRequired: true,
      paymentRequired: true
    });
    await page.locator('#walletWithdrawForm [name="amount"]').fill("10000");
    const feePreview = await page.locator("#withdrawFeePreview").innerText();
    assert.match(feePreview, /Fee 5%:\s*500 MMK/);
    assert.match(feePreview, /10,500 MMK/);
    await page.locator('[data-wallet-amount="10000"]').click();
    assert.equal(await page.locator('#walletDepositForm [name="amount"]').inputValue(), "10000");
    check("customer wallet navigation, deposit/withdraw form rules and 5% fee preview");

    // Exercise the customer deposit/withdrawal submit handlers with intercepted
    // responses. These browser checks verify request payloads and CSRF wiring
    // without creating real wallet requests or changing even the disposable DB.
    let depositUiRequest = null;
    await page.route("**/api/customer/wallet/deposits", async route => {
      const request = route.request();
      if (request.method() !== "POST") return route.continue();
      depositUiRequest = {
        method: request.method(),
        headers: await request.allHeaders(),
        body: request.postData() || ""
      };
      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify({ depositId: 987001 })
      });
    });
    await page.locator('#walletDepositForm [name="amount"]').fill("10000");
    await page.locator('#walletDepositForm [name="payment"][value="KBZPay"]').check();
    await page.locator('#walletDepositForm [name="proof"]').setInputFiles({
      name: "ci-proof.png",
      mimeType: "image/png",
      buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/WioAAAAASUVORK5CYII=", "base64")
    });
    await page.locator('#walletDepositForm button[type="submit"]').click();
    await page.waitForFunction(() => document.querySelector("#walletMessage")?.textContent.includes("Deposit #987001"));
    assert.equal(depositUiRequest?.method, "POST");
    assert.match(depositUiRequest?.headers?.["x-csrf-token"] || "", /^[a-f0-9]{64}$/i);
    assert.match(depositUiRequest?.headers?.["content-type"] || "", /^multipart\/form-data;/i);
    assert.match(depositUiRequest?.body || "", /name="amount"\r\n\r\n10000/);
    assert.match(depositUiRequest?.body || "", /name="payment"\r\n\r\nKBZPay/);
    assert.match(depositUiRequest?.body || "", /filename="ci-proof\.png"/);
    check("customer deposit form submits amount, payment method and proof with CSRF; API response is rendered");

    let withdrawalUiRequest = null;
    await page.route("**/api/customer/wallet/withdrawals", async route => {
      const request = route.request();
      if (request.method() !== "POST") return route.continue();
      withdrawalUiRequest = {
        method: request.method(),
        headers: await request.allHeaders(),
        body: request.postData() || ""
      };
      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify({ withdrawalId: 987002 })
      });
    });
    await page.locator('#walletWithdrawForm [name="amount"]').fill("10000");
    await page.locator('#walletWithdrawForm [name="payment_method"]').selectOption("WavePay");
    await page.locator('#walletWithdrawForm [name="phone_number"]').fill("09123456789");
    await page.locator('#walletWithdrawForm [name="account_name"]').fill("CI Synthetic Account");
    page.once("dialog", dialog => dialog.accept());
    await page.locator('#walletWithdrawForm button[type="submit"]').click();
    await page.waitForFunction(() => document.querySelector("#withdrawalMessage")?.textContent.includes("Withdrawal #987002"));
    assert.equal(withdrawalUiRequest?.method, "POST");
    assert.match(withdrawalUiRequest?.headers?.["x-csrf-token"] || "", /^[a-f0-9]{64}$/i);
    const withdrawalBody = new URLSearchParams(withdrawalUiRequest?.body || "");
    assert.equal(withdrawalBody.get("amount"), "10000");
    assert.equal(withdrawalBody.get("payment_method"), "WavePay");
    assert.equal(withdrawalBody.get("phone_number"), "09123456789");
    assert.equal(withdrawalBody.get("account_name"), "CI Synthetic Account");
    check("customer withdrawal form selects WavePay and submits payout method, amount, contact details and CSRF; API response is rendered");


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
    // Diagnose the storefront handler and its in-memory catalog before invoking it.
    const detailDebug = await page.evaluate((id) => ({
      handler: typeof window.openGameDetail,
      catalogGameIds: typeof games !== "undefined" && Array.isArray(games) ? games.map(game => String(game.id)) : null,
      requestedGameId: String(id),
      catalogSectionHidden: document.querySelector("#gameCatalogSection")?.hidden,
      detailSectionHidden: document.querySelector("#gameDetailSection")?.hidden
    }), auditGameId);
    console.log("GAME DETAIL DIAGNOSTIC: " + JSON.stringify(detailDebug));
    assert.equal(detailDebug.handler, "function", "Storefront game detail handler must be globally callable");
    assert.ok(detailDebug.catalogGameIds?.includes(String(auditGameId)),
      "Seeded game must exist in the storefront's in-memory catalog");
    const detailTimeline = await page.evaluate(async (id) => {
      const node = document.querySelector("#gameDetailSection");
      const events = [];
      const mutations = [];
      const observer = new MutationObserver(() => mutations.push({
        hidden: node.hidden,
        hiddenAttribute: node.hasAttribute("hidden"),
        at: Math.round(performance.now())
      }));
      observer.observe(node, { attributes: true, attributeFilter: ["hidden", "class", "style"] });
      const originalShowAppPage = window.showAppPage;
      const originalOpenGameDetail = window.openGameDetail;
      window.showAppPage = function (...args) {
        events.push({ type: "showAppPage", args, at: Math.round(performance.now()) });
        return originalShowAppPage.apply(this, args);
      };
      window.openGameDetail = function (...args) {
        events.push({ type: "openGameDetail", args, at: Math.round(performance.now()) });
        return originalOpenGameDetail.apply(this, args);
      };
      window.addEventListener("popstate", () => events.push({ type: "popstate", at: Math.round(performance.now()) }), { once: true });
      window.addEventListener("hashchange", () => events.push({ type: "hashchange", at: Math.round(performance.now()) }), { once: true });
      window.openGameDetail(String(id));
      const snapshot = () => {
        const chain = [];
        for (let el = node; el; el = el.parentElement) {
          const css = getComputedStyle(el);
          const rect = el.getBoundingClientRect();
          chain.push({tag:el.tagName,id:el.id,classes:String(el.className||""),hidden:el.hidden,display:css.display,visibility:css.visibility,opacity:css.opacity,width:Math.round(rect.width),height:Math.round(rect.height)});
        }
        const css = getComputedStyle(node);
        const rect = node.getBoundingClientRect();
        return {detailHidden:node.hidden,catalogHidden:document.querySelector("#gameCatalogSection")?.hidden,detailComputed:{display:css.display,visibility:css.visibility,opacity:css.opacity,x:rect.x,y:rect.y,width:rect.width,height:rect.height},ancestorChain:chain,historyState:history.state,hash:location.hash};
      };
      const immediate = snapshot();
      await new Promise(resolve => setTimeout(resolve, 750));
      observer.disconnect();
      window.showAppPage = originalShowAppPage;
      window.openGameDetail = originalOpenGameDetail;
      return { immediate, after750ms: snapshot(), events, mutations };
    }, auditGameId);
    console.log("GAME DETAIL TIMELINE: " + JSON.stringify(detailTimeline));
    assert.equal(detailTimeline.immediate.detailHidden, false,
      "openGameDetail must immediately reveal the game detail section");
    assert.equal(detailTimeline.after750ms.detailHidden, false,
      "game detail section must remain visible after navigation settles");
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

    const pages = [
      ["games", "#gameSection"],
      ["suppliers", "#suppliersPage"],
      ["supplier-cost-changes", "#supplierCostChangesPage"],
      ["wallet", "#walletPage"],
      ["customers", "#customersPage"],
      ["orders", "#ordersPage"],
      ["reports", "#reportsPage"],
      ["dashboard", "#dashboardPage"]
    ];
    // Use synthetic pending records in the browser only. Never approve/reject or mutate a real wallet.
    await page.route("**/api/admin/wallet/deposits", route => route.fulfill({
      status: 200, contentType: "application/json",
      body: JSON.stringify([{
        id: 910001, username: "audit_customer", email: "audit@example.invalid",
        amount: 10000, payment_method: "KBZPay", status: "Pending",
        created_at: "2026-01-01T00:00:00.000Z"
      }])
    }));
    await page.route("**/api/admin/wallet/withdrawals", route => route.fulfill({
      status: 200, contentType: "application/json",
      body: JSON.stringify([{
        id: 920001, customer_id: 910001, username: "audit_customer",
        email: "audit@example.invalid", amount: 10000, fee_amount: 500,
        held_amount: 10500, payment_method: "KBZPay",
        phone_number: "09-000000000", account_name: "Audit Customer",
        status: "Pending", created_at: "2026-01-01T00:00:00.000Z"
      }, {
        id: 920002, customer_id: 910002, username: "legacy_audit_customer",
        email: "legacy-audit@example.invalid", amount: 5000, fee_amount: 250,
        held_amount: 5250, payment_method: null,
        phone_number: "09-000000001", account_name: "Legacy Audit Customer",
        status: "Pending", created_at: "2025-01-01T00:00:00.000Z"
      }])
    }));
    // Synthetic supplier fixtures are intercepted in the browser; no supplier records or prices are written.
    await page.route("**/api/admin/suppliers", route => route.fulfill({
      status: 200, contentType: "application/json",
      body: JSON.stringify({ suppliers: [{
        id: 930001, name: "CI Audit Supplier", code: "CI-SUPPLIER",
        base_url: "https://supplier.invalid/api", enabled: true,
        created_at: "2026-01-01T00:00:00.000Z"
      }] })
    }));
    await page.route("**/api/admin/suppliers/930001", route => route.fulfill({
      status: 200, contentType: "application/json",
      body: JSON.stringify({
        supplier: {
          id: 930001, name: "CI Audit Supplier", code: "CI-SUPPLIER",
          base_url: "https://supplier.invalid/api", enabled: true,
          created_at: "2026-01-01T00:00:00.000Z"
        },
        gameMappings: [{
          id: 930011, game_id: auditGameId, supplier_game_id: 930012,
          game_name: "CI Audit Game " + runId, supplier_game_name: "CI Supplier Game",
          supplier_game_code: "CI-GAME", active: true
        }],
        packageMappings: [{
          id: 930021, package_id: auditPackageId, game_id: auditGameId,
          game_name: "CI Audit Game " + runId, package_title: "CI Test Package 1000",
          price_usd: 0.25, supplier_cost: 0.10, supplier_currency: "USD",
          supplier_catalog_game_name: "CI Supplier Game",
          supplier_catalog_package_name: "CI Supplier Package",
          mapped_supplier_package_code: "CI-PACKAGE", supplier_package_code: "CI-PACKAGE",
          active: true
        }]
      })
    }));
    await page.route("**/api/admin/suppliers/930001/catalog", route => route.fulfill({
      status: 200, contentType: "application/json",
      body: JSON.stringify({
        games: [{ id: 930012, supplier_id: 930001, name: "CI Supplier Game", supplier_game_code: "CI-GAME", active: true }],
        packages: [{
          id: 930013, supplier_id: 930001, supplier_game_id: 930012,
          supplier_game_name: "CI Supplier Game", name: "CI Supplier Package",
          supplier_package_code: "CI-PACKAGE", cost: 0.10, currency: "USD", active: true
        }]
      })
    }));
    await page.route("**/api/admin/suppliers/930001/price-history", route => route.fulfill({
      status: 200, contentType: "application/json", body: JSON.stringify({ history: [] })
    }));
    for (let i = 0; i < pages.length; i++) {
      const [name, selector] = pages[i];
      const navIndex = { dashboard: 0, games: 1, suppliers: 2, "supplier-cost-changes": 3, wallet: 4, customers: 5, orders: 6, reports: 7 }[name];
      await page.locator(".nav-item").nth(navIndex).click();
      await page.locator(selector).waitFor({ state: "visible" });
      check("admin navigation: " + name);
      // Verify every admin section remains within the viewport at common phone, tablet and desktop widths.
      for (const width of [320, 360, 390, 768, 1280, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        const layout = await page.evaluate(selector => ({
          viewport: innerWidth,
          documentWidth: document.documentElement.scrollWidth,
          bodyWidth: document.body.scrollWidth,
          sectionVisible: !!document.querySelector(selector) &&
            getComputedStyle(document.querySelector(selector)).display !== "none",
          overflowElements: Array.from(document.querySelectorAll(selector + ", " + selector + " *"))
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
            .slice(0, 20)
        }), selector);
        assert.ok(layout.sectionVisible, "Admin " + name + " section must remain visible at " + width + "px");
        assert.ok(layout.documentWidth <= layout.viewport + 1,
          "Admin " + name + " section must not overflow " + width + "px viewport: " + JSON.stringify(layout));
        check("admin " + name + " responsive layout at " + width + "px", layout);
      }
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      if (name === "games") {
        // Open the synthetic game and exercise settings validation without saving.
        const gameCard = page.locator('#games .game-admin-card[data-game-id="' + auditGameId + '"]');
        await gameCard.waitFor({ state: "visible" });
        await gameCard.click();
        await page.locator("#packageSection").waitFor({ state: "visible" });
        assert.match(await page.locator("#adminGameTitle").innerText(), /CI Audit Game/);
        await page.locator("#store-package-" + auditPackageId).waitFor({ state: "visible" });
        await page.locator("#settingServerType").selectOption("select");
        await page.locator("#settingServerRequired").check();
        await page.locator("#settingServerOptions").fill("");
        await page.locator('#gameSettingsForm button[type="submit"]').click();
        assert.match(await page.locator("#gameSettingsMessage").innerText(), /ရွေးချယ်စရာများ ထည့်ပါ/);
        assert.equal(await page.locator('#gameSettingsForm button[type="submit"]').isDisabled(), false);
        check("admin game/package detail renders and invalid dropdown settings are blocked before save");
        await page.locator("#packageSection > button.secondary").click();
        await page.locator("#gameSection").waitFor({ state: "visible" });
      }
      if (name === "suppliers") {
        const supplierCard = page.locator('#supplierList [role="button"]').filter({ hasText: "CI Audit Supplier" });
        await supplierCard.waitFor({ state: "visible" });
        await supplierCard.click();
        await page.locator("#supplierDetail").waitFor({ state: "visible" });
        await page.waitForFunction(() => document.querySelector("#supplierDetailName")?.textContent === "CI Audit Supplier");
        const supplierDetails = await page.locator("#supplierTabDetails").innerText();
        assert.match(supplierDetails, /CI-SUPPLIER/);
        assert.match(supplierDetails, /Enabled/);
        assert.match(supplierDetails, /supplier\.invalid/);

        await page.locator('#supplierDetailTabs button').filter({ hasText: "Supplier Catalog" }).click();
        await page.locator("#sourceGameList").waitFor({ state: "visible" });
        assert.match(await page.locator("#sourceGameList").innerText(), /CI Supplier Game/);
        assert.match(await page.locator("#sourcePackageList").innerText(), /CI Supplier Package/);
        assert.match(await page.locator("#sourcePackageList").innerText(), /0\.100000 USD/);

        // Supplier catalog CRUD safety: exercise edit rendering and client-side
        // validation only. Never submit a valid mutation or confirm a deletion.
        await page.locator("#sourceGameList").getByRole("button", { name: "Edit" }).first().click();
        assert.equal(await page.locator("#sourceGameName").inputValue(), "CI Supplier Game");
        assert.equal(await page.locator("#sourceGameCode").inputValue(), "CI-GAME");
        await page.locator("#sourceGameName").fill("");
        await page.getByRole("button", { name: "Save Supplier Game" }).click();
        assert.match(await page.locator("#sourceGameMessage").innerText(), /Name ဖြည့်ပါ/);

        await page.locator("#sourcePackageList").getByRole("button", { name: "Edit" }).first().click();
        assert.equal(await page.locator("#sourcePackageName").inputValue(), "CI Supplier Package");
        assert.equal(await page.locator("#sourcePackageCost").inputValue(), "0.1");
        await page.locator("#sourcePackageName").fill("");
        await page.getByRole("button", { name: "Save Supplier Package" }).click();
        assert.match(await page.locator("#sourcePackageMessage").innerText(), /Name ဖြည့်ပါ/);
        await page.locator("#sourcePackageName").fill("CI Supplier Package");
        await page.locator("#sourcePackageCost").fill("-1");
        await page.getByRole("button", { name: "Save Supplier Package" }).click();
        assert.match(await page.locator("#sourcePackageMessage").innerText(), /Cost မှန်ကန်စွာ/);

        page.once("dialog", dialog => dialog.dismiss());
        await page.locator("#sourceGameList").getByRole("button", { name: "Delete" }).first().click();
        page.once("dialog", dialog => dialog.dismiss());
        await page.locator("#sourcePackageList").getByRole("button", { name: "Delete" }).first().click();
        assert.deepEqual(supplierMutationRequests, [], "Supplier catalog validation/edit/delete-cancel checks must not send mutation requests");
        check("admin supplier catalog edit forms, required-name and nonnegative-cost validation, and cancelled deletes remain read-only");

        await page.locator('#supplierDetailTabs button').filter({ hasText: "Game Mapping" }).click();
        await page.locator("#supplierGameResults .item").waitFor({ state: "visible" });
        assert.match(await page.locator("#supplierGameResults").innerText(), /CI Audit Game/);
        assert.match(await page.locator("#supplierGameResults").innerText(), /CI-GAME/);
        await page.locator("#supplierGameSearch").fill("not-a-real-game");
        assert.match(await page.locator("#supplierGameResults").innerText(), /မရှိပါ/);
        await page.locator("#supplierGameSearch").fill("CI Audit Game");
        await page.locator("#supplierGameStatusFilter").selectOption("mapped");
        assert.match(await page.locator("#supplierGameResultCount").innerText(), /1 \/ 1/);

        await page.locator('#supplierDetailTabs button').filter({ hasText: "Package Mapping" }).click();
        await page.locator("#supplierPackageResults .item").waitFor({ state: "visible" });
        assert.match(await page.locator("#supplierPackageResults").innerText(), /CI Test Package 1000/);
        assert.match(await page.locator("#supplierPackageResults").innerText(), /CI-PACKAGE/);
        await page.locator("#supplierPackageSearch").fill("no-such-package");
        assert.match(await page.locator("#supplierPackageResults").innerText(), /မရှိပါ/);
        await page.locator("#supplierPackageSearch").fill("CI-PACKAGE");
        await page.locator("#supplierPackageStatusFilter").selectOption("mapped");
        assert.match(await page.locator("#supplierPackageResultCount").innerText(), /1 \/ 1/);

        await page.locator('#supplierDetailTabs button').filter({ hasText: "Pricing" }).click();
        const pricingPanel = await page.locator("#supplierTabPricing").innerText();
        assert.match(pricingPanel, /CI Test Package 1000/);
        assert.match(pricingPanel, /\$0\.2500 USD/);
        assert.match(pricingPanel, /0\.100000 USD/);
        assert.doesNotMatch(pricingPanel, /Supplier Cost သည် Store USD Price ထက် မြင့်နေပါသည်/);
        assert.deepEqual(supplierMutationRequests, [], "Supplier detail/catalog/mapping/pricing audit must remain read-only");
        check("admin supplier detail, source catalog, game/package mapping filters and USD cost comparison render without mutations");
        await page.locator("#supplierDetailTabs button").filter({ hasText: "Supplier Details" }).click();
        await page.locator("#supplierDetail button.supplier-toggle").waitFor({ state: "visible" });

        // Exercise the confirmation dialog but cancel it. This verifies the
        // safety gate without sending any supplier status mutation.
        let supplierConfirmType = null;
        page.once("dialog", async (dialog) => {
          supplierConfirmType = dialog.type();
          await dialog.dismiss();
        });
        await page.locator("#supplierDetail button.supplier-toggle").click();
        assert.equal(supplierConfirmType, "confirm");
        assert.deepEqual(supplierMutationRequests, [], "Cancelling supplier status confirmation must not send a mutation");
        check("supplier enable/disable confirmation can be cancelled without sending a mutation");

      }
      if (name === "customers") {
        await page.locator("#customers").getByRole("button", { name: /Customer အသေးစိတ်/ }).first().click();
        await page.locator("#customerDetail").waitFor({ state: "visible" });
        // openCustomerDetail performs two asynchronous API reads; wait for the
        // loading placeholder to be replaced before asserting rendered details.
        await page.waitForFunction(() => {
          const content = document.querySelector("#customerDetailContent");
          return !!content && !content.innerText.includes("Customer အသေးစိတ် ဖတ်ရှုနေပါသည်...");
        });
        const customerDetail = await page.locator("#customerDetailContent").innerText();
        assert.match(customerDetail, new RegExp(username));
        assert.ok(customerDetail.includes(email), "Admin customer detail must show the synthetic customer email");
        assert.match(customerDetail, /49,000 MMK/);
        assert.match(customerDetail, /Purchase/);
        assert.match(customerDetail, new RegExp("CI-PLAYER-" + runId));
        assert.match(customerDetail, /CI Audit Game/);
        check("admin customer detail shows synthetic wallet balance, purchase transaction and order history");
        await page.locator("#customerDetail button").click();
        await page.locator("#customers").waitFor({ state: "visible" });
      }
      if (name === "reports") {
        // The report page loads two authenticated, read-only analytics endpoints.
        await page.waitForFunction(() => {
          const summary = document.querySelector("#salesSummary")?.innerText || "";
          const daily = document.querySelectorAll("#dailySales p").length;
          const chartBars = document.querySelectorAll("#salesChart > div").length;
          const games = document.querySelector("#gameSales")?.innerText || "";
          return summary.includes("Sales Overview")
            && summary.includes("Customer & Website Statistics")
            && daily === 7
            && chartBars === 7
            && games.includes("CI Audit Game");
        }, { timeout: 15000 });
        const reportSummary = await page.locator("#salesSummary").innerText();
        assert.match(reportSummary, /Today Orders/);
        assert.match(reportSummary, /Today Revenue/);
        assert.match(reportSummary, /စုစုပေါင်း Orders/);
        assert.match(reportSummary, /စုစုပေါင်း Registered Customers/);
        assert.match(reportSummary, /Unique Website Visitors/);
        assert.match(reportSummary, /Unique Package Buyers/);
        assert.equal(await page.locator("#dailySales p").count(), 7);
        assert.equal(await page.locator("#salesChart > div").count(), 7);
        const gameReport = await page.locator("#gameSales").innerText();
        assert.match(gameReport, /CI Audit Game/);
        check("admin sales report renders seven-day revenue, customer/visitor/buyer statistics and synthetic game sales");
      }
      if (name === "orders") {
        await page.locator("#orders").getByText("Order #" + purchaseState.rows[0].id, { exact: true }).waitFor({ state: "visible" });
        const orderList = await page.locator("#orders").innerText();
        assert.match(orderList, /CI Audit Game/);
        assert.match(orderList, /CI Test Package 1000/);
        assert.match(orderList, new RegExp("CI-PLAYER-" + runId));
        assert.match(orderList, /1,000 MMK/);
        assert.ok(Number(await page.locator("#orderPendingCount").innerText()) >= 1,
          "Pending count must include the newly created synthetic order; other seeded pending orders may also exist");
        await page.locator('#orderTabs [data-csp-action*="Completed"]').click();
        assert.match(await page.locator("#orders").innerText(), /ဒီအမျိုးအစားမှာ Order မရှိသေးပါ/);
        await page.locator('#orderTabs [data-csp-action*="Pending"]').click();
        assert.match(await page.locator("#orders").innerText(), new RegExp("Order #" + purchaseState.rows[0].id));

        // The next-supplier preview must remain a GET-only, read-only UI action.
        const previewRequests = [];
        await page.route("**/api/admin/orders/" + purchaseState.rows[0].id + "/next-supplier-preview", async route => {
          previewRequests.push({ method: route.request().method(), url: route.request().url() });
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              order_id: purchaseState.rows[0].id,
              reason: "eligible_supplier",
              attempt_number: 1,
              supplier: {
                provider_id: 940001, provider_code: "CI-ONLY",
                provider_name: "CI Preview Supplier",
                supplier_game_code: "CI-GAME",
                supplier_package_code: "CI-PACKAGE",
                cost: 0.1, currency: "USD"
              },
              read_only: true
            })
          });
        });
        let previewDialog = "";
        page.once("dialog", async dialog => {
          previewDialog = dialog.message();
          await dialog.accept();
        });
        const previewButton = page.locator("#orders .item").filter({
          hasText: "Order #" + purchaseState.rows[0].id
        }).getByRole("button", { name: "Next Supplier Preview" });
        await previewButton.waitFor({ state: "visible" });
        assert.equal(await page.evaluate(() => typeof window.previewNextSupplier), "function",
          "Next Supplier Preview action must be available to the CSP-safe delegated handler");
        // Invoke the same public UI handler directly so the browser audit tests
        // the preview request and dialog independently of delegated-click wiring.
        await page.evaluate(async orderId => window.previewNextSupplier(orderId), purchaseState.rows[0].id);
        assert.match(previewDialog, /CI Preview Supplier/);
        assert.match(previewDialog, /0\.1 USD/);
        assert.match(previewDialog, /Read-only: Yes/);
        assert.deepEqual(previewRequests.map(x => x.method), ["GET"],
          "Next Supplier Preview must not issue a supplier mutation or dispatch request");
        check("admin order next-supplier preview displays synthetic supplier details using GET only");

        // Order status API guards: invalid states and unknown IDs must be rejected
        // without changing the synthetic purchase or its wallet balance.
        const statusGuardResults = await page.evaluate(async orderId => {
          const csrfResponse = await fetch("/api/csrf-token", { credentials: "same-origin", cache: "no-store" });
          const csrfData = await csrfResponse.json();
          const send = async (id, status) => {
            const response = await fetch("/api/admin/orders/" + id, {
              method: "PATCH",
              credentials: "same-origin",
              headers: { "content-type": "application/json", "x-csrf-token": csrfData.csrfToken },
              body: JSON.stringify({ status })
            });
            return { status: response.status, body: await response.json() };
          };
          return {
            invalidStatus: await send(orderId, "Unknown"),
            missingOrder: await send(2147483000, "Rejected")
          };
        }, purchaseState.rows[0].id);
        assert.equal(statusGuardResults.invalidStatus.status, 400,
          "Invalid order status must be rejected before any database mutation");
        assert.equal(statusGuardResults.missingOrder.status, 404,
          "Unknown order ID must not be refunded or changed");
        const unchangedPurchase = await db.query(
          "SELECT o.status,w.balance FROM orders o JOIN wallets w ON w.customer_id=o.customer_id WHERE o.id=$1",
          [purchaseState.rows[0].id]
        );
        assert.equal(unchangedPurchase.rowCount, 1);
        assert.equal(unchangedPurchase.rows[0].status, "Pending");
        assert.equal(Number(unchangedPurchase.rows[0].balance), 49000);
        check("admin order status API rejects invalid status and nonexistent order without mutation");


        // Supplier-attempt transition guards and rejection refunds use isolated,
        // synthetic orders in the disposable CI database only.
        const providerResult = await db.query(
          "SELECT id FROM supplier_providers WHERE code='HEXZ' LIMIT 1"
        );
        assert.equal(providerResult.rowCount, 1, "A built-in disabled supplier slot must exist for FK-safe synthetic attempts");
        const providerId = providerResult.rows[0].id;
        const makeSyntheticOrder = async (suffix, attemptStatus) => {
          const insertedOrder = await db.query(
            `INSERT INTO orders
              (game_name,package_name,price,player_id,server_id,payment,proof_file,customer_id,status,created_at)
             SELECT game_name,package_name,price,$2,server_id,payment,proof_file,customer_id,'Pending',NOW()
             FROM orders WHERE id=$1
             RETURNING id`,
            [purchaseState.rows[0].id, "CI-ORDER-GUARD-" + runId + "-" + suffix]
          );
          assert.equal(insertedOrder.rowCount, 1);
          const orderId = insertedOrder.rows[0].id;
          await db.query(
            `INSERT INTO supplier_orders
              (order_id,provider_id,idempotency_key,status,attempts,attempt_number)
             VALUES($1,$2,$3,$4,1,1)`,
            [orderId, providerId, "ci-order-guard-" + runId + "-" + suffix, attemptStatus]
          );
          return orderId;
        };
        const unresolvedOrderId = await makeSyntheticOrder("unresolved", "Pending");
        const failedAttemptOrderId = await makeSyntheticOrder("failed", "Failed");
        const requestOrderStatus = async (id, status) => page.evaluate(async ({ id, status }) => {
          const csrfResponse = await fetch("/api/csrf-token", {
            credentials: "same-origin", cache: "no-store"
          });
          const csrfData = await csrfResponse.json();
          const response = await fetch("/api/admin/orders/" + id, {
            method: "PATCH",
            credentials: "same-origin",
            headers: { "content-type": "application/json", "x-csrf-token": csrfData.csrfToken },
            body: JSON.stringify({ status })
          });
          return { status: response.status, body: await response.json() };
        }, { id, status });

        const blockedCompletion = await requestOrderStatus(unresolvedOrderId, "Completed");
        assert.equal(blockedCompletion.status, 409,
          "An order with an unresolved supplier attempt must not be marked Completed");
        const blockedRejection = await requestOrderStatus(unresolvedOrderId, "Rejected");
        assert.equal(blockedRejection.status, 409,
          "An order with an unresolved supplier attempt must not be rejected/refunded");
        const unresolvedState = await db.query(
          `SELECT o.status AS order_status, so.status AS supplier_status, w.balance
           FROM orders o JOIN supplier_orders so ON so.order_id=o.id
           JOIN wallets w ON w.customer_id=o.customer_id WHERE o.id=$1`,
          [unresolvedOrderId]
        );
        assert.equal(unresolvedState.rowCount, 1);
        assert.equal(unresolvedState.rows[0].order_status, "Pending");
        assert.equal(unresolvedState.rows[0].supplier_status, "Pending");
        assert.equal(Number(unresolvedState.rows[0].balance), 49000,
          "Blocked supplier transitions must not change the synthetic wallet");

        const acceptedRejection = await requestOrderStatus(failedAttemptOrderId, "Rejected");
        assert.equal(acceptedRejection.status, 200);
        assert.equal(acceptedRejection.body.refunded, true);
        const duplicateRejection = await requestOrderStatus(failedAttemptOrderId, "Rejected");
        assert.equal(duplicateRejection.status, 409,
          "A terminal rejected order must not be refunded a second time");
        const refundState = await db.query(
          `SELECT o.status AS order_status, w.balance,
                  COUNT(wt.id)::int AS refund_count,
                  COALESCE(SUM(wt.amount),0)::bigint AS refund_total
           FROM orders o JOIN wallets w ON w.customer_id=o.customer_id
           LEFT JOIN wallet_transactions wt
             ON wt.customer_id=o.customer_id AND wt.reference_id='ORDER_REFUND:'||o.id
             AND wt.transaction_type='REFUND'
           WHERE o.id=$1 GROUP BY o.id,o.status,w.balance`,
          [failedAttemptOrderId]
        );
        assert.equal(refundState.rowCount, 1);
        assert.equal(refundState.rows[0].order_status, "Rejected");
        assert.equal(Number(refundState.rows[0].balance), 50000,
          "A single synthetic rejection must refund the 1,000 MMK order exactly once");
        assert.equal(refundState.rows[0].refund_count, 1);
        assert.equal(Number(refundState.rows[0].refund_total), 1000);

        // Both supported legacy external payment methods must never mint
        // an in-app wallet credit when rejected. Legitimate external refunds
        // remain a manual owner action after verifying the receipt.
        for (const paymentMethod of ["KBZPay", "WavePay"]) {
          const externalOrderId = await makeSyntheticOrder(`external-${paymentMethod.toLowerCase()}`, "Failed");
          await db.query("UPDATE orders SET payment=$1 WHERE id=$2", [paymentMethod, externalOrderId]);
          const externalRejection = await requestOrderStatus(externalOrderId, "Rejected");
          assert.equal(externalRejection.status, 200, `${paymentMethod} rejection should succeed`);
          assert.equal(externalRejection.body.refunded, false);
          assert.equal(externalRejection.body.refund_mode, "manual_external");
          const externalRefundState = await db.query(
            `SELECT o.status AS order_status, w.balance,
                    COUNT(wt.id)::int AS refund_count,
                    COALESCE(SUM(wt.amount),0)::bigint AS refund_total
             FROM orders o JOIN wallets w ON w.customer_id=o.customer_id
             LEFT JOIN wallet_transactions wt
               ON wt.customer_id=o.customer_id AND wt.reference_id='ORDER_REFUND:'||o.id
               AND wt.transaction_type='REFUND'
             WHERE o.id=$1 GROUP BY o.id,o.status,w.balance`,
            [externalOrderId]
          );
          assert.equal(externalRefundState.rowCount, 1);
          assert.equal(externalRefundState.rows[0].order_status, "Rejected");
          assert.equal(Number(externalRefundState.rows[0].balance), 50000,
            `Rejecting a ${paymentMethod} order must not credit the in-app wallet`);
          assert.equal(externalRefundState.rows[0].refund_count, 0);
          assert.equal(Number(externalRefundState.rows[0].refund_total), 0);
        }
        check("legacy KBZPay and WavePay order rejection do not create in-app wallet refunds");

        // Synthetic supplier-attempt reconciliation checks (disposable CI database only).
        const getAttemptId = async orderId => (await db.query(
          "SELECT id FROM supplier_orders WHERE order_id=$1 ORDER BY id DESC LIMIT 1", [orderId]
        )).rows[0].id;
        const reconcile = async (orderId, attemptId, status, reason) => page.evaluate(async args => {
          const token = await (await fetch("/api/csrf-token", { credentials:"same-origin" })).json();
          const response = await fetch("/api/admin/orders/" + args.orderId +
            "/supplier-attempts/" + args.attemptId + "/reconcile", {
              method:"POST", credentials:"same-origin",
              headers:{"content-type":"application/json","x-csrf-token":token.csrfToken},
              body:JSON.stringify({status:args.status,reason:args.reason})
            });
          return {status:response.status,body:await response.json()};
        }, {orderId,attemptId,status,reason});
        const unknownFailedOrder = await makeSyntheticOrder("reconcile-failed","Unknown");
        const unknownFailedAttempt = await getAttemptId(unknownFailedOrder);
        assert.equal((await reconcile(unknownFailedOrder,unknownFailedAttempt,"Pending","invalid status test")).status,400);
        assert.equal((await reconcile(unknownFailedOrder,unknownFailedAttempt,"Failed","valid CI failure reason")).status,200);
        assert.equal((await reconcile(unknownFailedOrder,unknownFailedAttempt,"Failed","duplicate CI failure reason")).status,409);
        const failedAudit = await db.query(
          "SELECT COUNT(*)::int AS n FROM supplier_attempt_reconciliations WHERE supplier_order_id=$1",
          [unknownFailedAttempt]
        );
        assert.equal(failedAudit.rows[0].n,1,"Reconciliation audit must be written exactly once");

        const blockedUnknownOrder = await makeSyntheticOrder("reconcile-blocked","Unknown");
        const blockedUnknownAttempt = await getAttemptId(blockedUnknownOrder);
        await db.query(
          "INSERT INTO supplier_orders (order_id,provider_id,idempotency_key,status,attempts,attempt_number) VALUES($1,$2,$3,'Pending',1,2)",
          [blockedUnknownOrder,providerId,"ci-reconcile-blocker-"+runId]
        );
        assert.equal((await reconcile(blockedUnknownOrder,blockedUnknownAttempt,"Completed","blocked completion CI reason")).status,409);
        const completedUnknownOrder = await makeSyntheticOrder("reconcile-completed","Unknown");
        const completedUnknownAttempt = await getAttemptId(completedUnknownOrder);
        assert.equal((await reconcile(completedUnknownOrder,completedUnknownAttempt,"Completed","supplier fulfillment verified by CI")).status,200);
        const completedState = await db.query(
          "SELECT o.status AS order_status,so.status AS attempt_status FROM orders o JOIN supplier_orders so ON so.order_id=o.id WHERE so.id=$1",
          [completedUnknownAttempt]
        );
        assert.equal(completedState.rows[0].order_status,"Completed");
        assert.equal(completedState.rows[0].attempt_status,"Completed");
        check("supplier-attempt reconciliation validates status, prevents duplicate audit, blocks unresolved siblings, and completes verified attempts");

        check("admin order completion/rejection block unresolved supplier attempts and refund a failed attempt exactly once");

        check("admin orders page lists the purchased order and filters Pending/Completed correctly");
      }
      if (name === "wallet") {
        await page.locator("#walletDeposits .item").waitFor({ state: "visible" });
        await page.locator("#adminWalletWithdrawals .item").first().waitFor({ state: "visible" });
        assert.match(await page.locator("#walletDeposits").innerText(), /Deposit #910001/);
        assert.match(await page.locator("#walletDeposits").innerText(), /10,000 MMK/);
        assert.equal(await page.locator("#walletDeposits button").count(), 2,
          "Pending synthetic deposit must expose Completed and Rejected controls");
        assert.match(await page.locator("#adminWalletWithdrawals").innerText(), /Withdrawal #920001/);
        assert.match(await page.locator("#adminWalletWithdrawals").innerText(), /Fee 5%: 500 MMK/);
        assert.match(await page.locator("#adminWalletWithdrawals").innerText(), /Held: 10,500 MMK/);
        assert.equal(await page.locator("#adminWalletWithdrawals .item").count(), 2,
          "Synthetic wallet list must include one known-method and one legacy withdrawal");
        assert.equal(await page.locator("#adminWalletWithdrawals button").count(), 4,
          "Known-method and legacy withdrawals must each expose two review controls");
        await page.locator('#walletTabs [data-csp-action*="Completed"]').click();
        assert.match(await page.locator("#walletDeposits").innerText(), /မှတ်တမ်းမရှိသေးပါ/);
        await page.locator('#walletTabs [data-csp-action*="Pending"]').click();
        assert.equal(await page.locator("#walletDeposits .item").count(), 1);
        await page.locator("#walletHistoryType").selectOption("PURCHASE");
        await page.locator("#walletHistoryList .item").waitFor({ state: "visible" });
        const purchaseHistory = await page.locator("#walletHistoryList").innerText();
        assert.match(purchaseHistory, /Purchase/);
        assert.match(purchaseHistory, new RegExp(username));
        await page.locator("#walletHistorySearch").fill(email);
        await page.waitForFunction(value => {
          const text = document.querySelector("#walletHistoryList")?.innerText || "";
          return text.includes(value) && !text.includes("Wallet မှတ်တမ်းဖတ်ရှုနေပါသည်...");
        }, email, { timeout: 10000 });
        assert.match(await page.locator("#walletHistoryList").innerText(), /Purchase/);
        check("admin wallet history filters synthetic purchase transactions by type and customer email");

        // Exercise the real admin review buttons while intercepting PATCH requests.
        // The synthetic pending rows remain unchanged in the disposable DB.
        const adminReviewRequests = [];
        const adminReviewDialogs = [];
        const adminReviewDialogDetails = [];
        let adminReviewDialogMode = "accept";
        const adminWalletDialogHandler = async dialog => {
          adminReviewDialogs.push(dialog.message());
          adminReviewDialogDetails.push({ type: dialog.type(), message: dialog.message() });
          if (dialog.type() === "prompt" && adminReviewDialogMode === "accept") {
            await dialog.accept("CI-only synthetic rejection reason");
          } else if (adminReviewDialogMode === "dismiss") {
            await dialog.dismiss();
          } else {
            await dialog.accept();
          }
        };
        page.on("dialog", adminWalletDialogHandler);
        await page.route("**/api/admin/wallet/deposits/910001", async route => {
          if (route.request().method() !== "PATCH") return route.continue();
          adminReviewRequests.push({
            endpoint: "deposit",
            method: route.request().method(),
            headers: await route.request().allHeaders(),
            body: route.request().postData() || ""
          });
          await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) });
        });
        await page.route("**/api/admin/wallet/withdrawals/920001", async route => {
          if (route.request().method() !== "PATCH") return route.continue();
          adminReviewRequests.push({
            endpoint: "withdrawal",
            method: route.request().method(),
            headers: await route.request().allHeaders(),
            body: route.request().postData() || ""
          });
          await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) });
        });
        const legacyCompletedControl = page.locator("#adminWalletWithdrawals .item").nth(1)
          .getByRole("button", { name: /Completed/ });
        assert.equal(await legacyCompletedControl.isDisabled(), true,
          "A legacy withdrawal without a known payout method must not offer completion");
        assert.match((await legacyCompletedControl.getAttribute("title")) || "", /unknown/i);
        const completedDepositResponse = page.waitForResponse(response =>
          response.url().includes("/api/admin/wallet/deposits/910001") &&
          response.request().method() === "PATCH"
        );
        await page.locator("#walletDeposits .item").getByRole("button", { name: /Completed/ }).click();
        await completedDepositResponse;

        const completedWithdrawalResponse = page.waitForResponse(response =>
          response.url().includes("/api/admin/wallet/withdrawals/920001") &&
          response.request().method() === "PATCH"
        );
        await page.locator("#adminWalletWithdrawals .item").first().getByRole("button", { name: /Completed/ }).click();
        await completedWithdrawalResponse;
        assert.deepEqual(adminReviewRequests.map(x => x.endpoint).sort(), ["deposit", "withdrawal"]);
        for (const request of adminReviewRequests) {
          assert.equal(request.method, "PATCH");
          assert.match(request.headers["x-csrf-token"] || "", /^[a-f0-9]{64}$/i,
            request.endpoint + " review must include CSRF");
          assert.equal(JSON.parse(request.body).status, "Completed");
        }
        assert.ok(adminReviewDialogs.some(x => x.includes("Deposit #910001")),
          "Deposit review must ask for confirmation");
        assert.ok(adminReviewDialogs.some(x => x.includes("Withdrawal #920001")),
          "Withdrawal review must ask for confirmation");
        assert.ok(adminReviewDialogs.some(x => x.includes("လုပ်ပြီးပါပြီ")),
          "Admin review must render its success alert");
        check("admin deposit and withdrawal Completed controls submit CSRF-protected PATCH requests and confirm success without mutating test rows");

        // Rejected actions are tested with intercepted PATCH responses only.
        // Dismiss each prompt/confirmation first to prove cancellation is inert.
        adminReviewDialogMode = "dismiss";
        const requestsBeforeCancelledDeposit = adminReviewRequests.length;
        await page.locator("#walletDeposits .item").getByRole("button", { name: /Rejected/ }).click();
        assert.equal(adminReviewRequests.length, requestsBeforeCancelledDeposit,
          "Cancelling deposit rejection must not send a PATCH request");

        adminReviewDialogMode = "accept";
        const acceptedDepositRejection = page.waitForResponse(response =>
          response.url().includes("/api/admin/wallet/deposits/910001") &&
          response.request().method() === "PATCH"
        );
        await page.locator("#walletDeposits .item").getByRole("button", { name: /Rejected/ }).click();
        await acceptedDepositRejection;
        const requestsBeforeCancelledWithdrawal = adminReviewRequests.length;

        adminReviewDialogMode = "dismiss";
        await page.locator("#adminWalletWithdrawals .item").first().getByRole("button", { name: /Rejected/ }).click();
        assert.equal(adminReviewRequests.length, requestsBeforeCancelledWithdrawal,
          "Cancelling withdrawal rejection prompt must not send a PATCH request");

        adminReviewDialogMode = "accept";
        await page.locator("#adminWalletWithdrawals .item").first().getByRole("button", { name: /Rejected/ }).click();

        const rejectedRequests = adminReviewRequests.slice(2);
        assert.deepEqual(rejectedRequests.map(x => x.endpoint).sort(), ["deposit", "withdrawal"]);
        const rejectedDeposit = rejectedRequests.find(x => x.endpoint === "deposit");
        const rejectedWithdrawal = rejectedRequests.find(x => x.endpoint === "withdrawal");
        assert.equal(JSON.parse(rejectedDeposit.body).status, "Rejected");
        assert.equal(JSON.parse(rejectedWithdrawal.body).status, "Rejected");
        assert.equal(JSON.parse(rejectedWithdrawal.body).rejection_reason, "CI-only synthetic rejection reason");
        for (const request of rejectedRequests) {
          assert.equal(request.method, "PATCH");
          assert.match(request.headers["x-csrf-token"] || "", /^[a-f0-9]{64}$/i,
            request.endpoint + " rejection must include CSRF");
        }
        assert.ok(adminReviewDialogDetails.some(x => x.type === "confirm" && x.message.includes("Deposit #910001")),
          "Deposit rejection must ask for confirmation");
        assert.ok(adminReviewDialogDetails.some(x => x.type === "prompt" && x.message.includes("Reject လုပ်ရသည့်အကြောင်းရင်း")),
          "Withdrawal rejection must ask for a reason");
        assert.ok(adminReviewDialogDetails.some(x => x.type === "confirm" && x.message.includes("Withdrawal #920001")),
          "Withdrawal rejection must ask for confirmation");
        assert.ok(adminReviewDialogDetails.some(x => x.type === "alert" && x.message.includes("Rejected")),
          "Rejected review must render a success alert");
        check("admin deposit/withdrawal Rejected controls require confirmation, collect withdrawal reason, submit CSRF-protected PATCH requests, and send no request when cancelled; responses intercepted without mutating test rows");
        page.off("dialog", adminWalletDialogHandler);
      }
      if (name === "supplier-cost-changes") {
        await page.waitForFunction(() => {
          const ids = ["supplierCostChangesList", "storePackagePriceChangesList",
            "manualPackagePriceChangesList", "pricingSettingsHistoryList"];
          return ids.every(id => {
            const text = document.getElementById(id)?.innerText || "";
            return !text.includes("ဖတ်ရှုနေပါသည်...");
          });
        }, { timeout: 15000 });
        for (const id of ["supplierCostChangesList", "storePackagePriceChangesList",
          "manualPackagePriceChangesList", "pricingSettingsHistoryList"]) {
          const text = await page.locator("#" + id).innerText();
          assert.doesNotMatch(text, /ဖတ်မရပါ|Error:/, id + " should load without an error");
        }
        await page.locator("#supplierCostTypeFilter").selectOption("increase");
        await page.locator("#supplierCostTypeFilter").selectOption("decrease");
        await page.locator("#supplierCostTypeFilter").selectOption("all");
        check("admin supplier, store package, manual package and pricing history panels load and cost filters respond");
      }
    }
    await capture("admin-pages");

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