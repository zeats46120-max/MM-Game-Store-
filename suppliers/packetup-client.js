"use strict";

const crypto = require("node:crypto");

const MAX_RESPONSE_BYTES = 1024 * 1024;
// The full read-only catalog can contain thousands of SKUs. Keep every other response capped at 1 MiB.
const MAX_CATALOG_RESPONSE_BYTES = 16 * 1024 * 1024;
const EMPTY_SHA256 = crypto.createHash("sha256").update("").digest("hex");

class PacketUpApiError extends Error {
  constructor(message, { status = null, code = null, detail = null, outcomeUnknown = false, retryAfterSeconds = null } = {}) {
    super(message);
    this.name = "PacketUpApiError";
    this.status = status;
    this.code = code;
    this.detail = detail;
    this.outcomeUnknown = Boolean(outcomeUnknown);
    this.retryAfterSeconds = Number.isSafeInteger(retryAfterSeconds) && retryAfterSeconds >= 0 && retryAfterSeconds <= 3600
      ? retryAfterSeconds
      : null;
  }
}

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function createSignature({ secret, timestamp, method, path, bodyText = "", idempotencyKey = "" }) {
  const bodyHash = bodyText ? sha256(bodyText) : EMPTY_SHA256;
  const lines = [String(timestamp), String(method).toUpperCase(), String(path), bodyHash];
  if (idempotencyKey) lines.push(String(idempotencyKey));
  return crypto.createHmac("sha256", secret).update(lines.join("\n")).digest("hex");
}

function requiredString(value, name, maxLength = 1024) {
  if (typeof value !== "string" || !value.trim() || value.length > maxLength) {
    throw new TypeError(name + " is required and must be a string of at most " + maxLength + " characters");
  }
  return value.trim();
}

// Preserve the exact decimal snapshot: no Number/float conversion and no rounding up.
function normalizeUsdCeiling(value) {
  if (typeof value !== "string" || !/^\d{1,12}(?:\.\d{1,8})?$/.test(value)) throw new TypeError("supplier USD ceiling is invalid");
  let [whole, fraction = ""] = value.split(".");
  whole=whole.replace(/^0+(?=\d)/,"");
  if(fraction.length>6 && /[1-9]/.test(fraction.slice(6)))throw new TypeError("supplier USD ceiling exceeds six decimal places");
  fraction=fraction.slice(0,6).replace(/0+$/,"").padEnd(2,"0");
  if(!/[1-9]/.test(whole+fraction))throw new TypeError("supplier USD ceiling must be positive");
  return whole+"."+fraction;
}

function createPacketUpClient({
  apiKey,
  secret,
  baseUrl = "https://packetuphub.com",
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  timeoutMs = 10000
} = {}) {
  const key = requiredString(apiKey, "apiKey", 256);
  const signingSecret = requiredString(secret, "secret", 512);
  if (typeof fetchImpl !== "function") throw new TypeError("fetchImpl must be a function");
  if (typeof now !== "function") throw new TypeError("now must be a function");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 60000) {
    throw new RangeError("timeoutMs must be an integer between 1000 and 60000");
  }

  const base = new URL(baseUrl);
  if (base.protocol !== "https:") throw new TypeError("PacketUP baseUrl must use HTTPS");
  if (base.username || base.password || base.search || base.hash || (base.pathname !== "/" && base.pathname !== "")) {
    throw new TypeError("PacketUP baseUrl must not contain credentials, query, or fragment");
  }
  const baseOrigin = base.origin;

  async function request(method, path, { body, idempotencyKey = "" } = {}) {
    const verb = String(method).toUpperCase();
    if (!path.startsWith("/v1/") || path.includes("#")) {
      throw new TypeError("PacketUP path must be an absolute /v1/ path");
    }
    if (idempotencyKey) {
      idempotencyKey = requiredString(idempotencyKey, "idempotencyKey", 100);
    }
    const bodyText = body === undefined ? "" : JSON.stringify(body);
    const timestamp = String(Math.floor(now() / 1000));
    if (!/^\d+$/.test(timestamp)) throw new TypeError("Clock returned an invalid timestamp");

    const headers = {
      "X-Api-Key": key,
      "X-Timestamp": timestamp,
      "X-Signature": createSignature({
        secret: signingSecret,
        timestamp,
        method: verb,
        path,
        bodyText,
        idempotencyKey
      }),
      "Accept": "application/json"
    };
    if (bodyText) headers["Content-Type"] = "application/json";
    if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;

    let response;
    try {
      response = await fetchImpl(new URL(path, baseOrigin), {
        method: verb,
        headers,
        redirect: "error",
        ...(bodyText ? { body: bodyText } : {}),
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch (error) {
      throw new PacketUpApiError(
        "PacketUP request transport failed; reconcile the order using the same idempotency key before any new attempt.",
        { code: "PACKETUP_NETWORK_ERROR", outcomeUnknown: verb === "POST" }
      );
    }

    const maxResponseBytes = verb === "GET" && path === "/v1/products" && response.ok
      ? MAX_CATALOG_RESPONSE_BYTES : MAX_RESPONSE_BYTES;
    const responseLimitMessage = "PacketUP response exceeded the " + (maxResponseBytes / (1024 * 1024)) + " MiB safety limit.";
    let responseText;
    try {
      const declaredLength = Number(response.headers?.get?.("content-length"));
      if (Number.isFinite(declaredLength) && declaredLength > maxResponseBytes) {
        throw new PacketUpApiError(responseLimitMessage, {
          status: response.status,
          code: "PACKETUP_RESPONSE_TOO_LARGE",
          outcomeUnknown: verb === "POST"
        });
      }

      if (response.body && typeof response.body.getReader === "function") {
        const reader = response.body.getReader();
        const chunks = [];
        let totalBytes = 0;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            const chunk = Buffer.from(value);
            totalBytes += chunk.length;
            if (totalBytes > maxResponseBytes) {
              await reader.cancel().catch(() => {});
              throw new PacketUpApiError(responseLimitMessage, {
                status: response.status,
                code: "PACKETUP_RESPONSE_TOO_LARGE",
                outcomeUnknown: verb === "POST"
              });
            }
            chunks.push(chunk);
          }
        } finally {
          reader.releaseLock?.();
        }
        responseText = Buffer.concat(chunks, totalBytes).toString("utf8");
      } else {
        responseText = await response.text();
        if (Buffer.byteLength(responseText, "utf8") > maxResponseBytes) {
          throw new PacketUpApiError(responseLimitMessage, {
            status: response.status,
            code: "PACKETUP_RESPONSE_TOO_LARGE",
            outcomeUnknown: verb === "POST"
          });
        }
      }
    } catch (error) {
      if (error instanceof PacketUpApiError) throw error;
      throw new PacketUpApiError("PacketUP response could not be read.", {
        status: response.status,
        code: "PACKETUP_RESPONSE_READ_FAILED",
        outcomeUnknown: verb === "POST"
      });
    }

    let data = {};
    if (responseText) {
      try {
        data = JSON.parse(responseText);
      } catch (error) {
        throw new PacketUpApiError("PacketUP returned invalid JSON.", {
          status: response.status,
          code: "PACKETUP_INVALID_RESPONSE",
          outcomeUnknown: verb === "POST"
        });
      }
    }

    if (!response.ok) {
      const code = typeof data.code === "string" ? data.code.slice(0, 100) : "PACKETUP_HTTP_ERROR";
      const detail = typeof data.detail === "string" ? data.detail.slice(0, 500) : null;
      const retryAfterHeader = response.headers?.get?.("retry-after");
      const retryAfterSeconds = typeof retryAfterHeader === "string" && /^\d{1,4}$/.test(retryAfterHeader.trim())
        ? Number(retryAfterHeader.trim())
        : null;
      throw new PacketUpApiError("PacketUP rejected the request (" + response.status + ").", {
        status: response.status,
        code,
        detail,
        retryAfterSeconds,
        outcomeUnknown: verb === "POST" && response.status >= 500
      });
    }
    return data;
  }

  return Object.freeze({
    getBalance() {
      return request("GET", "/v1/balance");
    },
    checkPlayer({sku,uid,zone}) {
      const body={sku:requiredString(sku,"sku",200),uid:requiredString(uid,"uid",128)};
      if(zone!==undefined)body.zone=requiredString(zone,"zone",128);
      return request("POST","/v1/players/check",{body});
    },
    listRecentOrders(limit=20) {
      if(!Number.isSafeInteger(limit)||limit<1||limit>20)throw new RangeError("limited recent orders only");
      return request("GET","/v1/orders?limit="+limit);
    },
    getProducts() {
      return request("GET", "/v1/products");
    },
    createOrder({ sku, quantity, uid, zone, maxUnitPrice, idempotencyKey } = {}) {
      const productSku = requiredString(sku, "sku", 200);
      if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 500) {
        throw new RangeError("quantity must be an integer between 1 and 500");
      }
      const payload = { sku: productSku, quantity };
      if (uid !== undefined) payload.uid = requiredString(uid, "uid", 200);
      if (zone !== undefined) payload.zone = requiredString(zone, "zone", 200);
      if (maxUnitPrice !== undefined) payload.max_unit_price = normalizeUsdCeiling(maxUnitPrice);
      const keyValue = requiredString(idempotencyKey, "idempotencyKey", 100);
      return request("POST", "/v1/orders", { body: payload, idempotencyKey: keyValue });
    },
    getOrder(id) {
      const orderId = requiredString(typeof id === "string" ? id : "", "orderId", 200);
      return request("GET", "/v1/orders/" + encodeURIComponent(orderId));
    }
  });
}

module.exports = { PacketUpApiError, createSignature, createPacketUpClient,
  normalizeUsdCeiling
};
