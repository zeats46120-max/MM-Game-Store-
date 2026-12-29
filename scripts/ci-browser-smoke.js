"use strict";

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const bcrypt = require("bcryptjs");
const { chromium } = require("playwright");
const { launchBrowserPage } = require("./ci-browser-launch");

const port = 3121;
const base = `http://127.0.0.1:${port}`;
let child;
let output = "";
const pageErrors = [];

async function waitForServer() {
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error("Application exited before browser tests: " + child.exitCode + "\n" + output);
    }
    try {
      const response = await fetch(base + "/health", { signal: AbortSignal.timeout(1500) });
      if (response.ok) return;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 300));
  }
  throw new Error("Application did not become healthy within 60 seconds.\n" + output);
}

(async () => {
  let browser;
  try {
    assert.ok(process.env.DATABASE_URL, "Isolated TEST_DATABASE_URL is required");
    const passwordHash = await bcrypt.hash("ci-only-browser-admin-password", 4);
    child = spawn(process.execPath, ["server.pg.js"], {
      env: {
        ...process.env,
        PORT: String(port),
        NODE_ENV: "test",
        SESSION_SECRET: "ci-only-browser-session-secret",
        ADMIN_USERNAME: "Amiga",
        ADMIN_PASSWORD_HASH: passwordHash,
        PROOF_STORAGE_DRIVER: "local"
      },
      stdio: ["ignore", "pipe", "pipe"]
    });
    child.stdout.on("data", chunk => output = (output + chunk.toString()).slice(-12000));
    child.stderr.on("data", chunk => output = (output + chunk.toString()).slice(-12000));
    await waitForServer();

    const launched = await launchBrowserPage({ chromium, label: "BROWSER", dumpio: true });
    browser = launched.browser;
    const page = launched.page;
    page.on("pageerror", error => pageErrors.push(error.message));

    const customerResponse = await page.goto(base + "/", { waitUntil: "networkidle", timeout: 30000 });
    assert.equal(customerResponse.status(), 200, "Customer storefront must return HTTP 200");
    assert.match(await page.title(), /MM GAME STORE/i, "Customer page title must identify MM Game Store");
    assert.ok(await page.locator("body").innerText().then(text => /MM GAME STORE/i.test(text)), "Customer storefront brand must render");
    assert.ok(await page.locator("#accountSection").count(), "Customer account section must exist");
    console.log("BROWSER PASS: customer storefront loads and account section renders");

    await page.setViewportSize({ width: 360, height: 780 });
    await page.reload({ waitUntil: "networkidle" });
    const customerOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    assert.equal(customerOverflow, false, "Customer storefront must not overflow a 360px mobile viewport");
    console.log("BROWSER PASS: customer storefront mobile layout at 360px");

    const adminResponse = await page.goto(base + "/admin.html", { waitUntil: "networkidle", timeout: 30000 });
    assert.equal(adminResponse.status(), 200, "Admin page must return HTTP 200");
    assert.match(await page.title(), /MM GAME STORE Admin/i, "Admin page title must render");
    assert.ok(await page.locator("#login").count(), "Admin login form must exist");
    assert.ok(await page.locator("#loginBox").isVisible(), "Admin login panel must be visible while unauthenticated");
    console.log("BROWSER PASS: admin login screen loads without authenticating");

    await page.setViewportSize({ width: 360, height: 780 });
    await page.reload({ waitUntil: "networkidle" });
    const adminOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    assert.equal(adminOverflow, false, "Admin login screen must not overflow a 360px mobile viewport");
    console.log("BROWSER PASS: admin login mobile layout at 360px");

    assert.deepEqual(pageErrors, [], "Browser pages must not emit uncaught JavaScript errors");
    console.log("BROWSER PASS: no uncaught JavaScript page errors");
    console.log("MMGS CUSTOMER + ADMIN BROWSER QA: PASS");
  } catch (error) {
    process.stderr.write(output);
    process.stderr.write((error && error.stack) || String(error));
    process.exitCode = 1;
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (child && child.exitCode === null) {
      child.kill("SIGTERM");
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 3000);
        child.once("exit", () => { clearTimeout(timer); resolve(); });
      });
      if (child.exitCode === null) child.kill("SIGKILL");
    }
  }
})();
