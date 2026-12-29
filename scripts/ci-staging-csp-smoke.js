"use strict";

const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const { launchBrowserPage } = require("./ci-browser-launch");

const base = (process.env.STAGING_BASE_URL || "https://mm-game-store-staging.onrender.com").replace(/\/+$/, "");
const violations = [];
const cspConsole = [];

async function inspectPage(page, path, width) {
  await page.setViewportSize({ width, height: 800 });
  const response = await page.goto(base + path, { waitUntil: "networkidle", timeout: 60000 });
  assert.ok(response, path + " navigation must return a response");
  assert.equal(response.status(), 200, path + " must return HTTP 200");

  const headers = response.headers();
  const reportOnly = headers["content-security-policy-report-only"];
  assert.ok(reportOnly, path + " must include Content-Security-Policy-Report-Only");
  assert.equal(headers["content-security-policy"], undefined, "CSP must remain report-only, not enforced");
  for (const directive of ["script-src 'self'", "style-src 'self'", "script-src-attr 'none'", "style-src-attr 'none'"]) {
    assert.ok(reportOnly.includes(directive), "Report-only CSP missing directive: " + directive);
  }

  if (width === 360) {
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    assert.equal(overflow, false, path + " must not overflow a 360px viewport");
  }

  const pageViolations = await page.evaluate(() => window.__mmgsCspViolations || []);
  violations.push(...pageViolations.map(item => ({ path, ...item })));
  console.log("STAGING PASS: " + path + " HTTP 200, report-only CSP header present, enforcement absent" + (width === 360 ? ", mobile 360px layout" : ""));
}

(async () => {
  let browser;
  try {
    const launched = await launchBrowserPage({ chromium, label: "STAGING BROWSER", dumpio: true });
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
    await inspectPage(page, "/admin.html", 1280);
    await inspectPage(page, "/admin.html", 360);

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
    if (browser) await browser.close().catch(() => {});
  }
})();
