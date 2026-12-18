"use strict";

const { setTimeout: delay } = require("node:timers/promises");

const RETRYABLE_STATUS_CODES = new Set([408, 429, 500, 502, 503, 504]);
const SENSITIVE_PATTERN = /(authorization|x-api-key|x-signature|secret|token|password|sk_[a-z0-9_]+|kh_[a-z0-9_]+|whsec_[a-z0-9_]+|hxd_(?:live|test)_[a-z0-9_]+)/gi;

function sanitizeErrorMessage(message) {
  return String(message || "Supplier request failed")
    .replace(SENSITIVE_PATTERN, "[REDACTED]")
    .replace(/[\r\n]+/g, " ")
    .slice(0, 240);
}

class SupplierError extends Error {
  constructor(message, { code = "SUPPLIER_ERROR", status = null, retryable = false, outcome = "Failed", provider = null } = {}) {
    super(sanitizeErrorMessage(message));
    this.name = "SupplierError";
    this.code = code;
    this.status = status;
    this.retryable = Boolean(retryable);
    this.outcome = outcome;
    this.provider = provider;
  }
}

class SupplierTimeoutError extends SupplierError {
  constructor(provider, timeoutMs) {
    super(`Supplier request timed out after ${timeoutMs}ms`, {
      code: "SUPPLIER_TIMEOUT",
      status: null,
      retryable: true,
      outcome: "Unknown",
      provider
    });
    this.name = "SupplierTimeoutError";
  }
}

function validateSupplierBaseUrl(rawUrl, { allowHttpLocalhost = false } = {}) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || "").trim());
  } catch {
    throw new SupplierError("Invalid supplier base URL", { code: "SUPPLIER_CONFIG_INVALID" });
  }
  const isLocal = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
  if (parsed.protocol !== "https:" && !(allowHttpLocalhost && isLocal && parsed.protocol === "http:")) {
    throw new SupplierError("Supplier base URL must use HTTPS", { code: "SUPPLIER_CONFIG_INVALID" });
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new SupplierError("Supplier base URL must not contain credentials, query, or fragment", {
      code: "SUPPLIER_CONFIG_INVALID"
    });
  }
  return parsed.toString().replace(/\/+$/, "");
}

async function readResponseTextLimited(response, maxBytes = 1024 * 1024) {
  const declaredLength = Number(response.headers?.get?.("content-length") || 0);
  if (declaredLength > maxBytes) {
    throw new SupplierError("Supplier response exceeded the 1 MiB limit", {
      code: "SUPPLIER_RESPONSE_TOO_LARGE", status: response.status, retryable: false,
      outcome: "Unknown", provider: response?.url || "SUPPLIER"
    });
  }

  // Native fetch exposes a stream; enforce the cap while reading rather than
  // buffering an untrusted supplier response before checking its size.
  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let total = 0;
    let result = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new SupplierError("Supplier response exceeded the 1 MiB limit", {
            code: "SUPPLIER_RESPONSE_TOO_LARGE", status: response.status, retryable: false,
            outcome: "Unknown", provider: "SUPPLIER"
          });
        }
        result += decoder.decode(value, { stream: true });
      }
      result += decoder.decode();
      return result;
    } finally {
      reader.releaseLock?.();
    }
  }

  // Test doubles and non-streaming fetch implementations use text().
  const text = await response.text();
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new SupplierError("Supplier response exceeded the 1 MiB limit", {
      code: "SUPPLIER_RESPONSE_TOO_LARGE", status: response.status, retryable: false,
      outcome: "Unknown", provider: "SUPPLIER"
    });
  }
  return text;
}

function isAbortOrTimeoutError(err) {
  if (!err) return false;
  return (
    err.name === "AbortError" ||
    err.name === "TimeoutError" ||
    err.code === "ABORT_ERR" ||
    err.code === "ETIMEDOUT" ||
    err.code === "UND_ERR_HEADERS_TIMEOUT" ||
    err.code === "UND_ERR_BODY_TIMEOUT"
  );
}

/**
 * Executes an HTTP request against a supplier API with strict timeout,
 * bounded exponential backoff retries on transient failures, and secret-safe errors.
 *
 * For non-GET mutations, retries are ONLY allowed when an explicit Idempotency-Key
 * is provided so duplicate supplier orders cannot be created on retries.
 */
async function executeSupplierRequest({
  provider,
  baseUrl,
  method = "GET",
  path = "/",
  rawBody = "",
  buildHeaders,
  idempotencyKey = null,
  timeoutMs = 10000,
  maxRetries = 2,
  baseRetryDelayMs = 200,
  fetchImpl = globalThis.fetch,
  allowHttpLocalhost = false
}) {
  if (typeof fetchImpl !== "function") {
    throw new SupplierError("Fetch implementation is unavailable", {
      code: "SUPPLIER_HTTP_UNAVAILABLE",
      provider
    });
  }

  const normalizedMethod = String(method || "GET").toUpperCase();
  const safeBaseUrl = validateSupplierBaseUrl(baseUrl, { allowHttpLocalhost });
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  const url = `${safeBaseUrl}${normalizedPath}`;
  const canRetryMutation = normalizedMethod === "GET" || normalizedMethod === "HEAD" || Boolean(idempotencyKey);
  const attemptsLimit = canRetryMutation ? Math.max(0, Number(maxRetries) || 0) + 1 : 1;
  const effectiveTimeoutMs = Math.max(50, Math.min(60000, Number(timeoutMs) || 10000));

  let lastError = null;

  for (let attempt = 1; attempt <= attemptsLimit; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), effectiveTimeoutMs);
    if (typeof timer.unref === "function") timer.unref();

    try {
      const headers = typeof buildHeaders === "function"
        ? buildHeaders({ method: normalizedMethod, path: normalizedPath, rawBody, idempotencyKey, attempt })
        : {};

      // Supplier endpoints must not redirect authenticated requests to another host.
      const response = await fetchImpl(url, {
        method: normalizedMethod,
        headers,
        body: normalizedMethod === "GET" || normalizedMethod === "HEAD" ? undefined : rawBody,
        signal: controller.signal,
        redirect: "manual"
      });

      if (response.status >= 300 && response.status < 400) {
        throw new SupplierError("Supplier endpoint returned a redirect; request blocked", {
          code: "SUPPLIER_REDIRECT_BLOCKED", status: response.status, retryable: false,
          outcome: normalizedMethod === "POST" ? "Unknown" : "Failed", provider
        });
      }
      const responseText = await readResponseTextLimited(response, 1024 * 1024);
      let json = null;
      if (responseText) {
        try {
          json = JSON.parse(responseText);
        } catch {
          json = null;
        }
      }

      if (response.ok) {
        return { status: response.status, json, text: responseText, attempts: attempt };
      }

      const retryable = RETRYABLE_STATUS_CODES.has(response.status);
      const problemCode = String(json?.code || json?.error_code || `HTTP_${response.status}`);
      const problemDetail = sanitizeErrorMessage(json?.detail || json?.title || json?.error || json?.message || `HTTP ${response.status}`);

      lastError = new SupplierError(problemDetail, {
        code: problemCode,
        status: response.status,
        retryable,
        outcome: retryable && normalizedMethod === "POST" ? "Unknown" : "Failed",
        provider
      });

      if (!retryable || attempt >= attemptsLimit) {
        throw lastError;
      }
    } catch (err) {
      if (err instanceof SupplierError) {
        lastError = err;
        if (!err.retryable || attempt >= attemptsLimit) {
          throw err;
        }
      } else if (isAbortOrTimeoutError(err)) {
        lastError = new SupplierTimeoutError(provider, effectiveTimeoutMs);
        if (attempt >= attemptsLimit) {
          throw lastError;
        }
      } else {
        lastError = new SupplierError(err?.message || "Network error contacting supplier", {
          code: "SUPPLIER_NETWORK_ERROR",
          retryable: true,
          outcome: normalizedMethod === "POST" ? "Unknown" : "Failed",
          provider
        });
        if (attempt >= attemptsLimit) {
          throw lastError;
        }
      }
    } finally {
      clearTimeout(timer);
    }

    const backoffMs = Math.min(2000, Math.max(10, Number(baseRetryDelayMs) || 200) * Math.pow(2, attempt - 1));
    await delay(backoffMs);
  }

  throw lastError || new SupplierError("Supplier request failed", { provider });
}

module.exports = {
  SupplierError,
  SupplierTimeoutError,
  executeSupplierRequest,
  validateSupplierBaseUrl,
  sanitizeErrorMessage
};
