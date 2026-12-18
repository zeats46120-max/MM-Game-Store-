"use strict";

const crypto = require("node:crypto");
const {
  SupplierError,
  SupplierTimeoutError,
  executeSupplierRequest,
  validateSupplierBaseUrl
} = require("./http-client");
const {
  sha256Hex,
  hmacSha256Hex,
  timingSafeEqualHex,
  getHeader,
  assertWebhookTimestamp,
  normalizeSupplierOrderStatus,
  isLiveOrdersEnabled
} = require("./base-adapter");

const DEFAULT_BASE_URL = "https://distribution.hexzrecargas.com/api/v1";
const PROVIDER_CODE = "HEXZ";

/**
 * Hexz Distribution API v1 request signing:
 * - Always carries `Authorization: Bearer hxd_test_...` / `hxd_live_...`
 * - When `apiSecret` is configured, attaches HMAC-SHA256 signature with timestamp + nonce:
 *   `{X-Timestamp}\n{X-Nonce}\n{METHOD}\n{pathWithQuery}\n{sha256Hex(rawBody)}`
 *   (Header names match standard Hexz Distribution security documentation; verify exact
 *    HMAC header names in the Hexz Portal once distributor account access is approved.)
 */
function buildHexzSigningString({ timestamp, nonce, method, pathWithQuery, rawBody = "" }) {
  return [
    String(timestamp),
    String(nonce),
    String(method || "GET").toUpperCase(),
    String(pathWithQuery || "/"),
    sha256Hex(rawBody || "")
  ].join("\n");
}

function signHexzRequest({ apiKey, apiSecret = "", timestamp, nonce, method, pathWithQuery, rawBody = "", idempotencyKey = "" }) {
  if (!String(apiSecret || "").trim()) {
    throw new SupplierError("Hexz API secret is required for authenticated requests", {
      code: "HEXZ_API_SECRET_REQUIRED", status: 503, provider: PROVIDER_CODE
    });
  }
  const headers = {
    Authorization: `Bearer ${String(apiKey)}`
  };
  if (rawBody) {
    headers["Content-Type"] = "application/json";
  }
  if (idempotencyKey) {
    headers["Idempotency-Key"] = String(idempotencyKey);
  }
  if (apiSecret) {
    const payload = buildHexzSigningString({ timestamp, nonce, method, pathWithQuery, rawBody });
    headers["X-Timestamp"] = String(timestamp);
    headers["X-Nonce"] = String(nonce);
    headers["X-Signature"] = hmacSha256Hex(apiSecret, payload);
  }
  return headers;
}

function createMockCatalog() {
  return [
    {
      id: "hxd-ff-100",
      game_code: "free-fire",
      game_name: "Free Fire",
      name: "100 Diamonds",
      region: "GLOBAL",
      price: "0.92",
      currency: "USD",
      requires_server_id: false,
      available: true
    },
    {
      id: "hxd-mlbb-86",
      game_code: "mobile-legends",
      game_name: "Mobile Legends",
      name: "86 Diamonds",
      region: "GLOBAL",
      price: "1.25",
      currency: "USD",
      requires_server_id: true,
      available: true
    },
    {
      id: "hxd-bs-100",
      game_code: "blood-strike",
      game_name: "Blood Strike",
      name: "100 Gold",
      region: "GLOBAL",
      price: "0.98",
      currency: "USD",
      requires_server_id: false,
      available: true
    }
  ];
}

function normalizeHexzProduct(item) {
  const gameName = String(item.game_name || item.game || item.category || "Unknown Game").trim();
  const gameCode = String(
    item.game_code || gameName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "game"
  ).trim();
  return {
    supplierGameCode: `hexz:${gameCode}`,
    supplierGameName: gameName,
    supplierPackageCode: String(item.id || item.product_id || item.sku || "").trim(),
    name: String(item.name || item.title || item.id || "").trim(),
    costUsd: Number(item.price ?? item.unit_price ?? item.cost),
    currency: String(item.currency || "USD").toUpperCase(),
    category: "topup",
    region: String(item.region || "GLOBAL"),
    kind: String(item.kind || "topup"),
    requiresServerId: Boolean(item.requires_server_id || item.zone_required),
    zoneLabel: item.requires_server_id ? "Server ID" : null,
    maxQuantity: Number(item.max_quantity) || 1,
    available: item.available !== false
  };
}

function createHexzAdapter({
  env = process.env,
  fetchImpl = globalThis.fetch,
  nowSeconds = () => Math.floor(Date.now() / 1000),
  nonceGenerator = () => crypto.randomBytes(12).toString("hex"),
  allowHttpLocalhost = false
} = {}) {
  const apiKey = String(env.HEXZ_API_KEY || "").trim();
  const apiSecret = String(env.HEXZ_API_SECRET || "").trim();
  const webhookSecret = String(env.HEXZ_WEBHOOK_SECRET || "").trim();
  const configuredMode = String(env.HEXZ_MODE || "").trim().toLowerCase();
  const hasApiKey = Boolean(apiKey);
  const isTestKey = apiKey.startsWith("hxd_test_");

  // Fail closed: missing or invalid mode remains Mock, even when credentials exist.
  // Hexz test keys can never select Live; explicit "live" with a test key stays Sandbox.
  let mode = "mock";
  // A provider-issued test key is intrinsically sandbox-only; it can never select Live.
  if (hasApiKey && isTestKey) {
    mode = "sandbox";
  } else if (hasApiKey && apiKey.startsWith("hxd_live_") && configuredMode === "live") {
    mode = "live";
  } else if (hasApiKey && apiKey.startsWith("hxd_live_")) {
    mode = "mock";
  } else if (hasApiKey && configuredMode === "sandbox") {
    mode = "sandbox";
  } else if (hasApiKey && configuredMode === "live") {
    mode = "mock";
  }

  const baseUrl = mode === "mock"
    ? DEFAULT_BASE_URL
    : validateSupplierBaseUrl(env.HEXZ_BASE_URL || DEFAULT_BASE_URL, { allowHttpLocalhost });
  const timeoutMs = Number(env.HEXZ_TIMEOUT_MS || env.SUPPLIER_TIMEOUT_MS || 10000);
  const maxRetries = Number(env.HEXZ_MAX_RETRIES || env.SUPPLIER_MAX_RETRIES || 2);

  const mockOrdersByIdempotency = new Map();
  const mockOrdersById = new Map();
  let mockOrderSeq = 5000;

  async function request({ method, path, bodyObj = null, idempotencyKey = null }) {
    const rawBody = bodyObj === null ? "" : JSON.stringify(bodyObj);
    return executeSupplierRequest({
      provider: PROVIDER_CODE,
      baseUrl,
      method,
      path,
      rawBody,
      idempotencyKey,
      timeoutMs,
      maxRetries,
      fetchImpl,
      allowHttpLocalhost,
      buildHeaders: ({ method: m, path: p, rawBody: b, idempotencyKey: idem }) =>
        signHexzRequest({
          apiKey,
          apiSecret,
          timestamp: nowSeconds(),
          nonce: nonceGenerator(),
          method: m,
          pathWithQuery: p,
          rawBody: b,
          idempotencyKey: idem
        })
    });
  }

  return {
    providerCode: PROVIDER_CODE,
    providerName: "Hexz Distribution",
    getMode() {
      return mode;
    },
    getRuntimeInfo() {
      return {
        providerCode: PROVIDER_CODE,
        providerName: "Hexz Distribution",
        mode,
        hasApiKey,
        isSandboxKey: isTestKey,
        hasApiSecret: Boolean(apiSecret),
        hasWebhookSecret: Boolean(webhookSecret),
        liveOrdersEnabled: isLiveOrdersEnabled(env),
        baseUrl: mode === "mock" ? null : baseUrl,
        capabilities: ["catalog", "balance", "player_validation", "order_submit", "order_status", "webhook"]
      };
    },

    async fetchCatalog() {
      if (mode === "mock") {
        return {
          mode,
          items: createMockCatalog().map(normalizeHexzProduct)
        };
      }
      const res = await request({ method: "GET", path: "/catalog" });
      const rawItems = Array.isArray(res.json?.items)
        ? res.json.items
        : (Array.isArray(res.json?.products) ? res.json.products : (Array.isArray(res.json) ? res.json : []));
      return { mode, items: rawItems.map(normalizeHexzProduct) };
    },

    async getBalance() {
      if (mode === "mock") {
        return {
          mode,
          available: "500.00",
          held: "0.00",
          currency: "USD",
          lowBalance: false,
          lowBalanceThreshold: "20.00"
        };
      }
      const res = await request({ method: "GET", path: "/balance" });
      const available = res.json?.available ?? res.json?.balance ?? "0.00";
      return {
        mode,
        available: String(available),
        held: String(res.json?.held ?? "0.00"),
        currency: String(res.json?.currency || "USD"),
        lowBalance: Boolean(res.json?.low_balance),
        lowBalanceThreshold: String(res.json?.low_balance_threshold ?? "20.00")
      };
    },

    async validatePlayer({ productCode, playerId, serverId = null }) {
      const productId = String(productCode || "").trim();
      const pid = String(playerId || "").trim();
      const sid = serverId ? String(serverId).trim() : "";
      if (!productId || !pid) {
        throw new SupplierError("productCode and playerId are required", {
          code: "INVALID_PLAYER_CHECK",
          provider: PROVIDER_CODE
        });
      }

      if (mode === "mock") {
        if (pid === "INVALID_PLAYER" || pid === "000000") {
          return { mode, status: "not_found", nickname: null, accountRegion: null, productRegion: null };
        }
        return {
          mode,
          status: "valid",
          nickname: `HexzPlayer_${pid.slice(0, 12)}`,
          accountRegion: "GLOBAL",
          productRegion: "GLOBAL"
        };
      }

      const bodyObj = { product_id: productId, player_id: pid };
      if (sid) bodyObj.server_id = sid;
      const res = await request({ method: "POST", path: "/player/validate", bodyObj });
      const valid = res.json?.valid === true || res.json?.status === "valid" || res.json?.result === "found";
      const notFound = res.json?.valid === false || res.json?.status === "not_found" || res.json?.result === "not_found";
      return {
        mode,
        status: valid ? "valid" : (notFound ? "not_found" : "unavailable"),
        nickname: res.json?.player_name || res.json?.nickname || res.json?.account_name || null,
        accountRegion: res.json?.region || null,
        productRegion: res.json?.product_region || null
      };
    },

    async submitOrder({ idempotencyKey, productCode, quantity = 1, playerId = null, serverId = null }) {
      const idem = String(idempotencyKey || "").trim();
      const productId = String(productCode || "").trim();
      const qty = Number(quantity) || 1;
      if (!idem || idem.length > 100) {
        throw new SupplierError("Valid Idempotency-Key (1-100 chars) is required", {
          code: "INVALID_IDEMPOTENCY_KEY",
          provider: PROVIDER_CODE
        });
      }
      if (!productId || !Number.isSafeInteger(qty) || qty < 1) {
        throw new SupplierError("Valid productCode and quantity are required", {
          code: "INVALID_ORDER_REQUEST",
          provider: PROVIDER_CODE
        });
      }

      if (mode === "mock") {
        if (String(playerId || "") === "SIMULATE_TIMEOUT") {
          throw new SupplierTimeoutError(PROVIDER_CODE, timeoutMs);
        }
        if (String(playerId || "") === "SIMULATE_FAIL") {
          return {
            mode,
            supplierOrderId: null,
            reference: idem,
            status: "Failed",
            unitPriceUsd: null,
            totalUsd: null,
            errorCode: "not_delivered",
            errorMessage: "Mock Hexz order failed"
          };
        }
        if (mockOrdersByIdempotency.has(idem)) {
          return { ...mockOrdersByIdempotency.get(idem), idempotentReplay: true };
        }
        const item = createMockCatalog().find(c => c.id === productId);
        const unitPrice = item ? item.price : "0.92";
        const orderId = `HXD-MOCK-${++mockOrderSeq}-${crypto.createHash("sha256").update(idem).digest("hex").slice(0, 8)}`;
        const record = {
          mode,
          supplierOrderId: orderId,
          reference: idem,
          status: "Processing",
          unitPriceUsd: unitPrice,
          totalUsd: (Number(unitPrice) * qty).toFixed(2),
          errorCode: null,
          errorMessage: null
        };
        mockOrdersByIdempotency.set(idem, record);
        mockOrdersById.set(orderId, { ...record, pollCount: 0 });
        return { ...record, idempotentReplay: false };
      }

      if (mode === "live" && !isLiveOrdersEnabled(env)) {
        throw new SupplierError("Live supplier order submission is disabled (set SUPPLIER_LIVE_ORDERS_ENABLED=true explicitly)", {
          code: "LIVE_ORDERS_DISABLED",
          provider: PROVIDER_CODE
        });
      }

      const target = {};
      if (playerId) target.player_id = String(playerId).trim();
      if (serverId) target.server_id = String(serverId).trim();

      // Official Hexz Distribution order payload format:
      // {"items":[{"product_id":"...","quantity":1,"target":{"player_id":"123456789"}}]}
      const res = await request({
        method: "POST",
        path: "/orders",
        idempotencyKey: idem,
        bodyObj: {
          items: [
            {
              product_id: productId,
              quantity: qty,
              target
            }
          ]
        }
      });

      const data = res.json || {};
      return {
        mode,
        supplierOrderId: data.id ? String(data.id) : (data.reference_code ? String(data.reference_code) : null),
        reference: data.reference_code ? String(data.reference_code) : idem,
        status: normalizeSupplierOrderStatus(data.status || "processing"),
        unitPriceUsd: data.unit_price ? String(data.unit_price) : null,
        totalUsd: data.total_amount ? String(data.total_amount) : null,
        errorCode: null,
        errorMessage: null
      };
    },

    async getOrderStatus({ supplierOrderId }) {
      const id = String(supplierOrderId || "").trim();
      if (!id) {
        throw new SupplierError("supplierOrderId is required", {
          code: "INVALID_ORDER_ID",
          provider: PROVIDER_CODE
        });
      }

      if (mode === "mock") {
        const existing = mockOrdersById.get(id);
        if (!existing) {
          return { mode, supplierOrderId: id, status: "Unknown", items: [], errorCode: "not_found", errorMessage: "Mock Hexz order not found" };
        }
        existing.pollCount += 1;
        existing.status = "Completed";
        return {
          mode,
          supplierOrderId: id,
          reference: existing.reference,
          status: existing.status,
          items: [{ id: `${id}-item-1`, status: "delivered" }],
          errorCode: null,
          errorMessage: null
        };
      }

      const res = await request({ method: "GET", path: `/orders/${encodeURIComponent(id)}` });
      const data = res.json || {};
      return {
        mode,
        supplierOrderId: data.id ? String(data.id) : id,
        reference: data.reference_code ? String(data.reference_code) : null,
        status: normalizeSupplierOrderStatus(data.status),
        items: Array.isArray(data.items) ? data.items : [],
        errorCode: null,
        errorMessage: null
      };
    },

    verifyAndParseWebhook({ rawBody, headers, secretOverride = null, nowSec = nowSeconds() }) {
      const secret = String(secretOverride || webhookSecret || "").trim();
      if (!secret) {
        return { ok: false, statusCode: 503, reason: "webhook_secret_not_configured" };
      }

      const rawText = Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : String(rawBody || "");
      const timestampHeader = getHeader(headers, "x-webhook-timestamp") || getHeader(headers, "x-timestamp");
      const signatureHeader = getHeader(headers, "x-webhook-signature") || getHeader(headers, "x-signature");
      const webhookId = getHeader(headers, "x-webhook-id") || getHeader(headers, "x-event-id");

      const tsCheck = assertWebhookTimestamp(timestampHeader, { nowSeconds: nowSec });
      if (!tsCheck.ok) {
        return { ok: false, statusCode: 401, reason: tsCheck.reason };
      }

      const expected = hmacSha256Hex(secret, `${tsCheck.timestamp}\n${rawText}`);
      const candidates = String(signatureHeader || "").split(",").map(s => s.trim().replace(/^sha256=/i, "")).filter(Boolean);
      const matched = candidates.some(sig => timingSafeEqualHex(expected, sig));
      if (!matched) {
        return { ok: false, statusCode: 401, reason: "invalid_signature" };
      }

      let body;
      try {
        body = JSON.parse(rawText);
      } catch {
        return { ok: false, statusCode: 400, reason: "invalid_json" };
      }

      const eventType = String(body?.event || body?.type || "").trim();
      const eventId = String(webhookId || body?.id || body?.event_id || "").trim();
      if (!eventId || !eventType) {
        return { ok: false, statusCode: 400, reason: "missing_event_metadata" };
      }

      const data = body?.data || body || {};
      let normalizedStatus = null;
      const lowerEvent = eventType.toLowerCase();
      if (["order.delivered", "order.completed"].includes(lowerEvent)) normalizedStatus = "Completed";
      else if (["order.failed", "order.not_delivered"].includes(lowerEvent)) normalizedStatus = "Failed";
      else if (["order.partially_delivered", "order.partially_completed", "order.partial"].includes(lowerEvent)) normalizedStatus = "Unknown";
      else if (lowerEvent.startsWith("order.")) normalizedStatus = normalizeSupplierOrderStatus(data.status);

      return {
        ok: true,
        providerCode: PROVIDER_CODE,
        eventId,
        eventType,
        supplierOrderId: data.order_id ? String(data.order_id) : (data.id ? String(data.id) : null),
        reference: data.idempotency_key ? String(data.idempotency_key) : (data.reference_code ? String(data.reference_code) : null),
        status: normalizedStatus,
        rawStatus: data.status ? String(data.status) : null
      };
    }
  };
}

module.exports = {
  PROVIDER_CODE,
  DEFAULT_BASE_URL,
  buildHexzSigningString,
  signHexzRequest,
  createHexzAdapter
};
