"use strict";

// Read-only smoke checks for MM Game Store Render staging.
// Safety: fixed staging origin, GET-only requests, no credentials, no writes.
const ALLOWED_ORIGIN = "https://mm-game-store-staging.onrender.com";
const supplied = process.env.MMGS_STAGING_URL || ALLOWED_ORIGIN;
let base;
try {
  base = new URL(supplied);
} catch {
  throw new Error("MMGS_STAGING_URL must be a valid URL");
}
if (base.origin !== ALLOWED_ORIGIN || base.pathname !== "/" || base.search || base.hash) {
  throw new Error("Safety stop: this test may access only the approved Render staging origin");
}

const checks = [
  { path: "/health", kind: "json", verify: body => body && body.ok === true },
  { path: "/", kind: "html" },
  { path: "/admin.html", kind: "html" },
  { path: "/api/catalog", kind: "json", verify: body =>
    body && Array.isArray(body.games) && Array.isArray(body.packages) },
  { path: "/api/customer/me", kind: "json", verify: body =>
    body && typeof body === "object" && body.loggedIn === false },
  { path: "/api/admin/me", kind: "json", verify: body =>
    body && typeof body === "object" && body.loggedIn === false }
];

async function requestWithRetry(path) {
  let lastError;
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    try {
      const response = await fetch(new URL(path, base), {
        method: "GET",
        redirect: "manual",
        cache: "no-store",
        signal: AbortSignal.timeout(30000),
        headers: { accept: "application/json, text/html;q=0.9" }
      });
      if (response.status >= 300 && response.status < 400) {
        throw new Error("unexpected redirect (not followed)");
      }
      if (!response.ok) throw new Error("HTTP " + response.status);
      return response;
    } catch (error) {
      lastError = error;
      if (attempt < 4) await new Promise(resolve => setTimeout(resolve, attempt * 5000));
    }
  }
  throw lastError;
}

(async () => {
  console.log("MMGS live staging smoke test");
  console.log("Origin: " + ALLOWED_ORIGIN);
  console.log("Mode: GET-only; no credentials; no data changes");
  let failed = 0;

  for (const check of checks) {
    try {
      const response = await requestWithRetry(check.path);
      const type = response.headers.get("content-type") || "";
      if (check.kind === "json" && !type.includes("application/json")) {
        throw new Error("expected JSON content-type, got " + (type || "missing"));
      }
      if (check.kind === "html" && !type.includes("text/html")) {
        throw new Error("expected HTML content-type, got " + (type || "missing"));
      }
      const body = check.kind === "json" ? await response.json() : await response.text();
      if (check.verify && !check.verify(body)) {
        throw new Error("response shape/content check failed");
      }
      console.log("PASS " + check.path + " HTTP " + response.status);
    } catch (error) {
      failed += 1;
      console.error("FAIL " + check.path + " — " + String(error.message || error));
    }
  }

  console.log("Result: " + (checks.length - failed) + "/" + checks.length + " passed");
  if (failed) process.exitCode = 1;
})().catch(error => {
  console.error("STOP:", error.message);
  process.exitCode = 1;
});
