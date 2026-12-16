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

const DEFAULT_BASE_URL = "https://packetuphub.com";
const PROVIDER_CODE = "PACKETUP";

/**
 * PacketUP HUB Reseller API v1 signature format (from official OpenAPI 3.0.3 spec):
 *   {X-Timestamp}\n{HTTP METHOD}\n{pathWithQuery}\n{sha256Hex(rawBody)}[\n{Idempotency-Key}]
 */
function buildPacketupSigningString({ timestamp, method, pathWithQuery, rawBody = "", idempotencyKey = "" }) {
  const lines = [
    String(timestamp),
    String(method || "GET").toUpperCase(),
    String(pathWithQuery || "/"),
    sha256Hex(rawBody || "")
  ];
  if (idempotencyKey) {
    lines.push(String(idempotencyKey));
  }
  return lines.join("\n");
}

function signPacketupRequest({ apiKey, apiSecret, timestamp, method, pathWithQuery, rawBody = "", idempotencyKey = "" }) {
  const payload = buildPacketupSigningString({ timestamp, method, pathWithQuery, rawBody, idempotencyKey });
  const headers = {
    "X-Api-Key": String(apiKey),
    "X-Timestamp": String(timestamp),
    "X-Signature": hmacSha256Hex(apiSecret, payload)
  };
  if (rawBody) {
    headers["Content-Type"] = "application/json";
  }
  if (idempotencyKey) {
    headers["Idempotency-Key"] = String(idempotencyKey);
  }
  return headers;
}

function createMockCatalog() {
  return [
    {
      sku: "mlbb-86",
      name: "Mobile Legends · 86 Diamonds",
      product: "Mobile Legends",
      denomination: "86 Diamonds",
      category: "topup",
      region: "GLOBAL",
      kind: "topup",
      zone_label: "Server ID",
      price: "1.23",
      max_quantity: 10,
      available: true
    },
    {
      sku: "pubg-660",
      name: "PUBG Mobile UC · 660 UC",
      product: "PUBG Mobile",
      denomination: "660 UC",
      category: "topup",
      region: "GLOBAL",
      kind: "topup",
      price: "8.40",
      max_quantity: 10,
      available: true
    },
    {
      sku: "ff-100",
      name: "Free Fire · 100 Diamonds",
      product: "Free Fire",
      denomination: "100 Diamonds",
      category: "topup",
      region: "GLOBAL",
      kind: "topup",
      price: "0.95",
      max_quantity: 10,
      available: true
    }
  ];
}

function normalizePacketupProduct(item) {
  const gameName = String(item.product || item.name || "Unknown Game").trim();
  const gameSlug = gameName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "game";
  return {
    supplierGameCode: `packetup:${gameSlug}`,
    supplierGameName: gameName,
    supplierPackageCode: String(item.sku || "").trim(),
    name: String(item.denomination || item.name || item.sku || "").trim(),
    costUsd: Number(item.price),
    currency: "USD",
    category: String(item.category || "topup"),
    region: String(item.region || "GLOBAL"),
    kind: String(item.kind || "topup"),
    requiresServerId: Boolean(item.zone_label),
    zoneLabel: item.zone_label ? String(item.zone_label) : null,
    maxQuantity: Number(item.max_quantity) || 1,
    available: item.available !== false
  };
}

function createPacketupAdapter({ env = process.env, fetchImpl = globalThis.fetch, nowSeconds = () => Math.floor(Date.now() / 1000), allowHttpLocalhost = false } = {}) {
  const apiKey = String(env.PACKETUP_API_KEY || "").trim();
  const apiSecret = String(env.PACKETUP_API_SECRET || "").trim();
  const webhookSecret = String(env.PACKETUP_WEBHOOK_SECRET || "").trim();
  const configuredMode = String(env.PACKETUP_MODE || "").trim().toLowerCase();
  const hasCredentials = Boolean(apiKey && apiSecret);
  // Fail closed: credentials alone must never select a network-enabled mode.
  // Only an explicit, recognized mode may enable Sandbox or Live.
  const mode = hasCredentials && configuredMode === "sandbox"
    ? "sandbox"
    : (hasCredentials && configuredMode === "live" ? "live" : "mock");
  const baseUrl = mode === "mock"
    ? DEFAULT_BASE_URL
    : validateSupplierBaseUrl(env.PACKETUP_BASE_URL || DEFAULT_BASE_URL, { allowHttpLocalhost });
  const timeoutMs = Number(env.PACKETUP_TIMEOUT_MS || env.SUPPLIER_TIMEOUT_MS || 10000);
  const maxRetries = Number(env.PACKETUP_MAX_RETRIES || env.SUPPLIER_MAX_RETRIES || 2);

  // Deterministic in-memory store for Mock mode only (zero external calls).
  const mockOrdersByIdempotency = new Map();
  const mockOrdersById = new Map();
  let mockOrderSeq = 1000;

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
        signPacketupRequest({
          apiKey,
          apiSecret,
          timestamp: nowSeconds(),
          method: m,
          pathWithQuery: p,
          rawBody: b,
          idempotencyKey: idem
        })
    });
  }

  return {
    providerCode: PROVIDER_CODE,
    providerName: "PacketUP HUB",
    getMode() {
      return mode;
    },
    getRuntimeInfo() {
      return {
        providerCode: PROVIDER_CODE,
        providerName: "PacketUP HUB",
        mode,
        hasApiKey: Boolean(apiKey),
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
          items: createMockCatalog().map(normalizePacketupProduct)
        };
      }
      const res = await request({ method: "GET", path: "/v1/products" });
      const items = Array.isArray(res.json?.items) ? res.json.items.map(normalizePacketupProduct) : [];
      return { mode, items };
    },

    async getBalance() {
      if (mode === "mock") {
        return {
          mode,
          available: "250.00",
          held: "0.00",
          currency: "USD",
          lowBalance: false,
          lowBalanceThreshold: "10.00"
        };
      }
      const res = await request({ method: "GET", path: "/v1/balance" });
      return {
        mode,
        available: String(res.json?.available ?? "0.00"),
        held: String(res.json?.held ?? "0.00"),
        currency: String(res.json?.currency || "USD"),
        lowBalance: Boolean(res.json?.low_balance),
        lowBalanceThreshold: String(res.json?.low_balance_threshold ?? "10.00")
      };
    },

    async validatePlayer({ productCode, playerId, serverId = null }) {
      const sku = String(productCode || "").trim();
      const uid = String(playerId || "").trim();
      const zone = serverId ? String(serverId).trim() : "";
      if (!sku || !uid) {
        throw new SupplierError("productCode and playerId are required", {
          code: "INVALID_PLAYER_CHECK",
          provider: PROVIDER_CODE
        });
      }

      if (mode === "mock") {
        if (uid === "INVALID_PLAYER" || uid === "000000") {
          return { mode, status: "not_found", nickname: null, accountRegion: null, productRegion: null };
        }
        if (uid === "WRONG_REGION") {
          return { mode, status: "wrong_region", nickname: "MockPlayer", accountRegion: "BR", productRegion: "GLOBAL" };
        }
        return {
          mode,
          status: "valid",
          nickname: `MockPlayer_${uid.slice(0, 12)}`,
          accountRegion: "GLOBAL",
          productRegion: "GLOBAL"
        };
      }

      const payload = { sku, uid };
      if (zone) payload.zone = zone;
      const res = await request({ method: "POST", path: "/v1/players/check", bodyObj: payload });
      const raw = String(res.json?.result || "unavailable");
      const status = raw === "found" ? "valid" : raw;
      return {
        mode,
        status,
        nickname: res.json?.nickname || null,
        accountRegion: res.json?.account_region || null,
        productRegion: res.json?.product_region || null
      };
    },

    async submitOrder({ idempotencyKey, productCode, quantity = 1, playerId = null, serverId = null, maxUnitPriceUsd = null }) {
      const idem = String(idempotencyKey || "").trim();
      const sku = String(productCode || "").trim();
      const qty = Number(quantity) || 1;
      if (!idem || idem.length > 100) {
        throw new SupplierError("Valid Idempotency-Key (1-100 chars) is required", {
          code: "INVALID_IDEMPOTENCY_KEY",
          provider: PROVIDER_CODE
        });
      }
      if (!sku || !Number.isSafeInteger(qty) || qty < 1) {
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
            errorCode: "refused",
            errorMessage: "Mock supplier refused order"
          };
        }
        if (mockOrdersByIdempotency.has(idem)) {
          return { ...mockOrdersByIdempotency.get(idem), idempotentReplay: true };
        }
        const catalogItem = createMockCatalog().find(c => c.sku === sku);
        const unitPrice = catalogItem ? catalogItem.price : "1.23";
        const orderId = `mock-pu-${++mockOrderSeq}-${crypto.createHash("sha256").update(idem).digest("hex").slice(0, 8)}`;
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

      const bodyObj = { sku, quantity: qty };
      if (playerId) bodyObj.uid = String(playerId).trim();
      if (serverId) bodyObj.zone = String(serverId).trim();
      if (maxUnitPriceUsd != null && maxUnitPriceUsd !== "") {
        bodyObj.max_unit_price = String(maxUnitPriceUsd);
      }

      const res = await request({
        method: "POST",
        path: "/v1/orders",
        bodyObj,
        idempotencyKey: idem
      });

      const data = res.json || {};
      return {
        mode,
        supplierOrderId: data.id ? String(data.id) : null,
        reference: data.reference ? String(data.reference) : idem,
        status: normalizeSupplierOrderStatus(data.status || "processing"),
        unitPriceUsd: data.unit_price ? String(data.unit_price) : null,
        totalUsd: data.total ? String(data.total) : null,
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
          return { mode, supplierOrderId: id, status: "Unknown", items: [], errorCode: "not_found", errorMessage: "Mock order not found" };
        }
        existing.pollCount += 1;
        existing.status = "Completed";
        return {
          mode,
          supplierOrderId: id,
          reference: existing.reference,
          status: existing.status,
          items: [{ id: `${id}-item-1`, status: "delivered", operation: `OP-${mockOrderSeq}` }],
          errorCode: null,
          errorMessage: null
        };
      }

      const res = await request({ method: "GET", path: `/v1/orders/${encodeURIComponent(id)}` });
      const data = res.json || {};
      return {
        mode,
        supplierOrderId: data.id ? String(data.id) : id,
        reference: data.reference ? String(data.reference) : null,
        status: normalizeSupplierOrderStatus(data.status),
        items: Array.isArray(data.items) ? data.items : [],
        errorCode: null,
        errorMessage: null
      };
    },

    /**
     * Verifies PacketUP HUB webhook signature:
     *   X-Webhook-Signature = lowercase hex HMAC-SHA256("{X-Webhook-Timestamp}\n{rawBody}", secret)
     * Supports comma-separated dual signatures during secret rotation.
     */
    verifyAndParseWebhook({ rawBody, headers, secretOverride = null, nowSec = nowSeconds() }) {
      const secret = String(secretOverride || webhookSecret || "").trim();
      if (!secret) {
        return { ok: false, statusCode: 503, reason: "webhook_secret_not_configured" };
      }

      const rawText = Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : String(rawBody || "");
      const webhookId = getHeader(headers, "x-webhook-id").trim();
      const eventHeader = getHeader(headers, "x-webhook-event").trim();
      const timestampHeader = getHeader(headers, "x-webhook-timestamp").trim();
      const signatureHeader = getHeader(headers, "x-webhook-signature").trim();

      const tsCheck = assertWebhookTimestamp(timestampHeader, { nowSeconds: nowSec });
      if (!tsCheck.ok) {
        return { ok: false, statusCode: 401, reason: tsCheck.reason };
      }

      const expected = hmacSha256Hex(secret, `${tsCheck.timestamp}\n${rawText}`);
      const candidates = signatureHeader.split(",").map(s => s.trim()).filter(Boolean);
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

      const eventType = String(body?.type || eventHeader || "").trim();
      const eventId = String(webhookId || body?.id || "").trim();
      if (!eventId || !eventType) {
        return { ok: false, statusCode: 400, reason: "missing_event_metadata" };
      }

      const data = body?.data || {};
      let normalizedStatus = null;
      if (eventType === "order.completed") normalizedStatus = "Completed";
      else if (eventType === "order.failed") normalizedStatus = "Failed";
      else if (eventType === "order.partially_completed" || eventType === "order.review") normalizedStatus = "Unknown";
      else if (eventType.startsWith("order.")) normalizedStatus = normalizeSupplierOrderStatus(data.status);

      return {
        ok: true,
        providerCode: PROVIDER_CODE,
        eventId,
        eventType,
        supplierOrderId: data.order_id ? String(data.order_id) : null,
        reference: data.reference ? String(data.reference) : null,
        status: normalizedStatus,
        rawStatus: data.status ? String(data.status) : null
      };
    }
  };
}

module.exports = {
  PROVIDER_CODE,
  DEFAULT_BASE_URL,
  buildPacketupSigningString,
  signPacketupRequest,
  createPacketupAdapter
};
