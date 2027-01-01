"use strict";

const assert = require("node:assert/strict");
const { chromium } = require("playwright");

const base = "https://mm-game-store-staging.onrender.com";
const violations = [];
const cspConsole = [];

function withTimeout(promise, timeoutMs, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + " exceeded " + timeoutMs + "ms")), timeoutMs);
    })
  ]).finally(() => clearTimeout(timer));
}

async function closeBrowserQuietly(browser) {
  if (!browser) return;
  try {
    await withTimeout(browser.close(), 10000, "Chromium close");
  } catch (_) {
    // A disconnected Chromium process must not pin CI cleanup.
  }
}

async function launchStagingPage() {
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
      candidate = await withTimeout(
        chromium.launch({ headless: true, timeout: 45000, dumpio: true, args }),
        50000,
        "Chromium launch"
      );
      candidate.on("disconnected", () => {
        console.warn("STAGING BROWSER: Chromium disconnected (attempt " + attempt + ")");
      });
      const page = await withTimeout(
        candidate.newPage({ viewport: { width: 1280, height: 800 } }),
        30000,
        "Chromium newPage"
      );
      console.log("STAGING BROWSER: page created on launch attempt " + attempt);
      return { browser: candidate, page };
    } catch (error) {
      lastError = error;
      if (candidate) await closeBrowserQuietly(candidate);
      console.warn("STAGING BROWSER: launch/page attempt " + attempt + " failed: " + error.message);
      if (attempt < 3) await new Promise(resolve => setTimeout(resolve, attempt * 1500));
    }
  }
  throw lastError || new Error("Unable to create staging browser page");
}

async function navigateWithTransientRetry(page, path) {
  let lastError;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      // CSP validation needs the complete page load, not an idle network.
      // The load event preserves resource execution checks while surfacing edge 429s promptly.
      const response = await page.goto(base + path, {
        waitUntil: "load",
        timeout: 60000
      });
      if (response && (response.status() === 429 || response.status() >= 500) && attempt < 4) {
        const retryAfter = response.headers()["retry-after"];
        let retryAfterMs = 0;
        if (retryAfter && /^\d+(?:\.\d+)?$/.test(retryAfter)) {
          retryAfterMs = Math.ceil(Number(retryAfter) * 1000);
        } else if (retryAfter) {
          const retryAt = Date.parse(retryAfter);
          if (Number.isFinite(retryAt)) retryAfterMs = Math.max(0, retryAt - Date.now());
        }
        const retryDelayMs = Math.max(5000 * attempt, retryAfterMs);
        if (retryDelayMs > 60000) {
          console.warn("STAGING HTTP: " + path + " returned " + response.status() +
            " with Retry-After beyond the 60s CI retry budget; preserving the response for an explicit failure");
          return response;
        }
        console.warn("STAGING HTTP: " + path + " returned " + response.status() +
          " (attempt " + attempt + "); retrying after " + retryDelayMs +
          "ms" + (response.status() === 429 ? " rate-limit backoff" : " possible free-instance cold start"));
        await new Promise(resolve => setTimeout(resolve, retryDelayMs));
        continue;
      }
      return response;
    } catch (error) {
      lastError = error;
      if (attempt === 4) throw error;
      console.warn("STAGING HTTP: navigation attempt " + attempt + " failed: " + error.message);
      await new Promise(resolve => setTimeout(resolve, 5000 * attempt));
    }
  }
  throw lastError || new Error("Staging navigation exhausted retries for " + path);
}

async function inspectPage(page, path, width) {
  await page.setViewportSize({ width, height: 800 });
  const response = await navigateWithTransientRetry(page, path);
  assert.ok(response, path + " navigation must return a response");
  assert.equal(response.status(), 200, path + " must return HTTP 200");

  assert.ok(await page.evaluate(async () => {
    const font = await document.fonts.load('16px "MMGS Myanmar"', 'မြန်မာ');
    return font.length && font.every(face => face.status === 'loaded');
  }), 'Myanmar font missing on ' + path);
  if (path === '/') {
    assert.equal(await page.locator('#bottomNavigation .store-icon').count(),5);
    const brandWidth = await page.locator('#siteHeader .brand').evaluate(el=>el.scrollWidth - el.clientWidth);
    assert.ok(brandWidth <= 1, 'Header text overflow at '+width);
    await page.locator('#themeToggle').click();
    assert.equal(await page.locator('body.light-theme').count(),1);
    await page.locator('#themeToggle').click();
    assert.equal(await page.locator('body.light-theme').count(),0);
  } else {
    assert.ok(await page.locator('#loginBox').isVisible());
    assert.equal(await page.locator('#amiLauncher .amiAvatar').count(),1);
  }
  console.log('STAGING FONT + THEME PASS: ' + path + ' ' + width);
  const headers = response.headers();
  const enforce = process.env.MMGS_CSP_ENFORCE === "true";
  const normal = "content-security-policy";
  const monitor = normal + "-report-only";
  const policy = headers[enforce ? normal : monitor];
  assert.ok(policy, path + " missing expected CSP header");
  assert.equal(headers[enforce ? monitor : normal], undefined);
  for (const directive of ["script-src 'self'", "style-src 'self'", "script-src-attr 'none'", "style-src-attr 'none'"]) {
    assert.ok(policy.includes(directive), "CSP missing directive: " + directive);
  }

  if (width === 360 && process.env.MMGS_STAGING_RESPONSIVE_QA === "true") {
    const overflowDetails = await page.evaluate(() => ({ viewport: window.innerWidth, documentWidth: document.documentElement.scrollWidth, bodyWidth: document.body.scrollWidth, offenders: Array.from(document.querySelectorAll("body *")).map(element => { const rect = element.getBoundingClientRect(); const style = getComputedStyle(element); return { tag: element.tagName, id: element.id, className: typeof element.className === "string" ? element.className.slice(0, 120) : "", left: Math.round(rect.left), right: Math.round(rect.right), width: Math.round(rect.width), position: style.position, overflowX: style.overflowX }; }).filter(item => item.right > window.innerWidth + 1 || item.left < -1).slice(0, 20) }));
    const overflow = overflowDetails.documentWidth > overflowDetails.viewport + 1;
    if (overflow) console.error("STAGING MOBILE OVERFLOW DETAILS: " + JSON.stringify(overflowDetails));
    assert.equal(overflow, false, path + " must not overflow a 360px viewport");
  } else if (width === 360) {
    console.log("STAGING MOBILE RESPONSIVE CHECK SKIPPED: enable MMGS_STAGING_RESPONSIVE_QA=true only after the responsive branch is deployed to staging; branch-local mobile checks remain mandatory");
  }

  const pageViolations = await page.evaluate(() => window.__mmgsCspViolations || []);
  violations.push(...pageViolations.map(item => ({ path, ...item })));
  console.log("STAGING PASS: " + path + " HTTP 200, CSP " + (enforce ? "enforced" : "report-only") + "" + (width === 360 ? ", mobile 360px layout" : ""));
}

(async () => {
  let browser;
  try {
    const launched = await launchStagingPage();
    browser = launched.browser;
    const page = launched.page;

    await page.addInitScript(() => {
      window.__mmgsCspViolations = [];
      document.addEventListener("securitypolicyviolation", event => {
        window.__mmgsCspViolations.push({
          directive: event.effectiveDirective,
          blockedURI: event.blockedURI,
          sourceFile: event.sourceFile,
          lineNumber: event.lineNumber,
          disposition: event.disposition
        });
      });
    });
    page.on("console", message => {
      const value = message.text();
      if (/content security policy|violat(?:e|ion)/i.test(value)) cspConsole.push(value);
    });

    await inspectPage(page, "/", 1280);
    await inspectPage(page, "/", 360);
    for (const id of ["homeGames","games"]) {
      await page.waitForFunction(id => {
        const root = document.getElementById(id);
        return !!root && (root.querySelector(".game") !== null || root.textContent.includes("No games available yet."));
      }, id, {timeout:15000});
    }
    console.log("STAGING PASS: both catalog containers rendered");
    await inspectPage(page, "/admin.html", 1280);
    await inspectPage(page, "/admin.html", 360);

    const securityChecks = await page.evaluate(async () => {
      const csrfResponse = await fetch("/api/csrf-token", { credentials: "same-origin" });
      const csrfBody = await csrfResponse.json();
      const meResponse = await fetch("/api/customer/me", { credentials: "same-origin" });
      const meBody = await meResponse.json();
      const adminMeResponse = await fetch("/api/admin/me", { credentials: "same-origin" });
      const adminMeBody = await adminMeResponse.json();
      const catalogResponse = await fetch("/api/catalog", { credentials: "same-origin" });
      const catalog = await catalogResponse.json();
      const health = await (await fetch("/health")).json();
      const walletResponse = await fetch("/api/customer/wallet", { credentials: "same-origin" });
      return {
        csrfStatus: csrfResponse.status,
        csrfTokenPresent: typeof csrfBody.csrfToken === "string" && csrfBody.csrfToken.length >= 32,
        customerMeStatus: meResponse.status,
        customerLoggedIn: meBody.loggedIn,
        adminMeStatus: adminMeResponse.status,
        adminLoggedIn: adminMeBody.loggedIn,
        catalogStatus: catalogResponse.status,
        healthy: health.ok === true,
        games: catalog.games.length, packages: catalog.packages.length,
        walletStatus: walletResponse.status
      };
    });
    assert.equal(securityChecks.csrfStatus, 200, "Staging CSRF token endpoint must respond");
    assert.equal(securityChecks.csrfTokenPresent, true, "Staging must issue a session CSRF token");
    assert.equal(securityChecks.customerMeStatus, 200, "Unauthenticated customer session check must respond");
    assert.equal(securityChecks.customerLoggedIn, false, "Staging browser context must remain customer-unauthenticated");
    assert.equal(securityChecks.adminMeStatus, 200, "Unauthenticated admin session check must respond");
    assert.equal(securityChecks.adminLoggedIn, false, "Staging browser context must remain admin-unauthenticated");
    assert.equal(securityChecks.catalogStatus, 200, "Public catalog endpoint must respond successfully");
    assert.equal(securityChecks.healthy, true);
    assert.ok([401, 404].includes(securityChecks.walletStatus),
      "Unauthenticated wallet endpoint must not disclose protected data");
    console.log("STAGING AUTH + PUBLIC API BOUNDARY PASS: " + JSON.stringify(securityChecks));
    console.log("STAGING AUTH ACCOUNT CREATION SKIPPED: no persistent staging test account was created");

    if (violations.length || cspConsole.length) {
      console.error("STAGING CSP VIOLATIONS:", JSON.stringify(violations, null, 2));
      console.error("STAGING CSP CONSOLE:", JSON.stringify(cspConsole, null, 2));
    }
    assert.deepEqual(violations, [], "Staging browser must not emit securitypolicyviolation events");
    assert.deepEqual(cspConsole, [], "Staging browser console must not report CSP violations");
    console.log("MMGS RENDER STAGING CSP BROWSER QA: PASS");
  } catch (error) {
    console.error((error && error.stack) || String(error));
    process.exitCode = 1;
  } finally {
    if (browser) await closeBrowserQuietly(browser);
  }
})();
