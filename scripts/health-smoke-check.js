"use strict";

const DEFAULT_TIMEOUT_MS = 10000;

function healthUrlFromBase(value) {
  if (!value) {
    throw new Error("SMOKE_BASE_URL is required");
  }

  const base = new URL(value);
  if (!["http:", "https:"].includes(base.protocol)) {
    throw new Error("SMOKE_BASE_URL must use HTTP or HTTPS");
  }
  if (base.username || base.password || base.search || base.hash) {
    throw new Error("SMOKE_BASE_URL must not contain credentials, query, or fragment");
  }

  return new URL("/health", base.origin);
}

async function runHealthSmokeCheck({
  baseUrl = process.env.SMOKE_BASE_URL,
  timeoutValue = process.env.SMOKE_TIMEOUT_MS || DEFAULT_TIMEOUT_MS,
  fetchImpl = fetch,
  logger = console
} = {}) {
  const url = healthUrlFromBase(baseUrl);
  const timeoutMs = Number(timeoutValue);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 60000) {
    throw new Error("SMOKE_TIMEOUT_MS must be an integer between 1000 and 60000");
  }

  const response = await fetchImpl(url, {
    method: "GET",
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(timeoutMs)
  });

  if (!response || typeof response.ok !== "boolean" || !response.headers ||
      typeof response.headers.get !== "function" || typeof response.json !== "function") {
    throw new Error("Health endpoint returned an invalid response");
  }

  const contentType = response.headers.get("content-type") || "";
  if (!response.ok) {
    throw new Error("Health endpoint returned HTTP " + response.status);
  }
  if (!contentType.toLowerCase().includes("application/json")) {
    throw new Error("Health endpoint did not return JSON");
  }

  const body = await response.json();
  if (!body || body.ok !== true) {
    throw new Error("Health endpoint did not report ok=true");
  }

  logger.log("Health check passed:", url.origin + "/health");
  return { ok: true, url };
}

async function main() {
  await runHealthSmokeCheck();
}

if (require.main === module) {
  main().catch(error => {
    console.error("Health check failed:", error.message);
    process.exitCode = 1;
  });
}

module.exports = { healthUrlFromBase, runHealthSmokeCheck };
