"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  hmacSha256Hex,
  normalizeSupplierOrderStatus,
  calculateStoreMmkPrice
} = require("../suppliers/base-adapter");
const {
  SupplierTimeoutError,
  executeSupplierRequest,
  validateSupplierBaseUrl,
  sanitizeErrorMessage
} = require("../suppliers/http-client");
const {
  buildPacketupSigningString,
  signPacketupRequest,
  createPacketupAdapter
} = require("../suppliers/packetup-adapter");
const {
  buildHexzSigningString,
  signHexzRequest,
  createHexzAdapter
} = require("../suppliers/hexz-adapter");
const {
  assertMockOrSandboxSupplierMode,
  syncSupplierCatalog,
  pollSupplierAttemptStatus
} = require("../suppliers/service");

test("MM Game Store pricing formula stays exact: Supplier USD * 1.035 * 6000 rounded to nearest 10 MMK", () => {
  assert.equal(calculateStoreMmkPrice(1.23), 7640);
  assert.equal(calculateStoreMmkPrice(1.0), 6210);
  assert.equal(calculateStoreMmkPrice(8.4), 52160);
  assert.equal(calculateStoreMmkPrice(0.92), 5710);
});

test("status normalization never maps partial, review, timeout, or unknown to Completed", () => {
  assert.equal(normalizeSupplierOrderStatus("completed"), "Completed");
  assert.equal(normalizeSupplierOrderStatus("delivered"), "Completed");
  assert.equal(normalizeSupplierOrderStatus("failed"), "Failed");
  assert.equal(normalizeSupplierOrderStatus("not_delivered"), "Failed");
  assert.equal(normalizeSupplierOrderStatus("processing"), "Processing");
  assert.equal(normalizeSupplierOrderStatus("partial"), "Unknown");
  assert.equal(normalizeSupplierOrderStatus("partially_completed"), "Unknown");
  assert.equal(normalizeSupplierOrderStatus("partially_delivered"), "Unknown");
  assert.equal(normalizeSupplierOrderStatus("review"), "Unknown");
  assert.equal(normalizeSupplierOrderStatus("timeout"), "Unknown");
  assert.equal(normalizeSupplierOrderStatus("unexpected_state"), "Unknown");
});

test("PacketUP HUB signing implements exact 4-line and 5-line (Idempotency-Key) HMAC-SHA256 format", () => {
  const getStr = buildPacketupSigningString({
    timestamp: 1730000000,
    method: "GET",
    pathWithQuery: "/v1/orders?limit=10",
    rawBody: ""
  });
  assert.equal(getStr.split("\n").length, 4);
  assert.equal(
    getStr,
    "1730000000\nGET\n/v1/orders?limit=10\ne3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
  );

  const postBody = JSON.stringify({ sku: "mlbb-86", quantity: 1, uid: "12345" });
  const postHeaders = signPacketupRequest({
    apiKey: "kh_test_key",
    apiSecret: "sk_test_secret",
    timestamp: 1730000000,
    method: "POST",
    pathWithQuery: "/v1/orders",
    rawBody: postBody,
    idempotencyKey: "MMGS-ORD-42-ATT-1-PACKETUP"
  });
  assert.equal(postHeaders["X-Api-Key"], "kh_test_key");
  assert.equal(postHeaders["X-Timestamp"], "1730000000");
  assert.equal(postHeaders["Idempotency-Key"], "MMGS-ORD-42-ATT-1-PACKETUP");
  assert.match(postHeaders["X-Signature"], /^[0-9a-f]{64}$/);
});

test("PacketUP HUB webhook verification supports dual-secret rotation and rejects invalid/stale requests", () => {
  const now = 1730000500;
  const adapter = createPacketupAdapter({
    env: { PACKETUP_WEBHOOK_SECRET: "whsec_new_secret" },
    nowSeconds: () => now
  });

  const payload = JSON.stringify({
    id: "evt-1001",
    type: "order.completed",
    created_at: "2026-12-16T00:00:00Z",
    data: { order_id: "ord-uuid-1", number: 55, reference: "MMGS-ORD-1-ATT-1-PACKETUP", status: "completed" }
  });
  const goodSig = hmacSha256Hex("whsec_new_secret", `${now}\n${payload}`);
  const oldSig = hmacSha256Hex("whsec_old_secret", `${now}\n${payload}`);

  const rotated = adapter.verifyAndParseWebhook({
    rawBody: payload,
    headers: {
      "x-webhook-id": "evt-1001",
      "x-webhook-event": "order.completed",
      "x-webhook-timestamp": String(now),
      "x-webhook-signature": `${oldSig}, ${goodSig}`
    },
    nowSec: now
  });
  assert.equal(rotated.ok, true);
  assert.equal(rotated.status, "Completed");
  assert.equal(rotated.supplierOrderId, "ord-uuid-1");

  // order.review and order.partially_completed must map to Unknown (never Completed)
  const reviewPayload = JSON.stringify({
    id: "evt-1002",
    type: "order.review",
    created_at: "2026-12-16T00:00:00Z",
    data: { order_id: "ord-uuid-2", reference: "MMGS-ORD-2-ATT-1-PACKETUP" }
  });
  const reviewSig = hmacSha256Hex("whsec_new_secret", `${now}\n${reviewPayload}`);
  const reviewRes = adapter.verifyAndParseWebhook({
    rawBody: reviewPayload,
    headers: {
      "x-webhook-id": "evt-1002",
      "x-webhook-event": "order.review",
      "x-webhook-timestamp": String(now),
      "x-webhook-signature": reviewSig
    },
    nowSec: now
  });
  assert.equal(reviewRes.ok, true);
  assert.equal(reviewRes.status, "Unknown");

  // Reject invalid signature
  const badSig = adapter.verifyAndParseWebhook({
    rawBody: payload,
    headers: {
      "x-webhook-id": "evt-1001",
      "x-webhook-event": "order.completed",
      "x-webhook-timestamp": String(now),
      "x-webhook-signature": "0".repeat(64)
    },
    nowSec: now
  });
  assert.equal(badSig.ok, false);
  assert.equal(badSig.statusCode, 401);

  // Reject stale timestamp (>300s old)
  const staleTs = now - 600;
  const staleSig = hmacSha256Hex("whsec_new_secret", `${staleTs}\n${payload}`);
  const stale = adapter.verifyAndParseWebhook({
    rawBody: payload,
    headers: {
      "x-webhook-id": "evt-1001",
      "x-webhook-event": "order.completed",
      "x-webhook-timestamp": String(staleTs),
      "x-webhook-signature": staleSig
    },
    nowSec: now
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.reason, "timestamp_out_of_window");
});

test("Hexz Distribution adapter detects hxd_test_ sandbox mode, signs requests, and verifies webhooks", () => {
  const now = 1730001000;
  const adapter = createHexzAdapter({
    env: {
      HEXZ_API_KEY: "hxd_test_synthetic_key",
      HEXZ_API_SECRET: "hexz_synthetic_secret",
      HEXZ_WEBHOOK_SECRET: "hexz_synthetic_whsec"
    },
    nowSeconds: () => now,
    nonceGenerator: () => "fixednonce1234"
  });
  assert.equal(adapter.getMode(), "sandbox");
  assert.equal(adapter.getRuntimeInfo().isSandboxKey, true);

  const signStr = buildHexzSigningString({
    timestamp: now,
    nonce: "fixednonce1234",
    method: "POST",
    pathWithQuery: "/orders",
    rawBody: '{"items":[]}'
  });
  assert.equal(signStr.split("\n").length, 5);

  const headers = signHexzRequest({
    apiKey: "hxd_test_synthetic_key",
    apiSecret: "hexz_synthetic_secret",
    timestamp: now,
    nonce: "fixednonce1234",
    method: "POST",
    pathWithQuery: "/orders",
    rawBody: '{"items":[]}',
    idempotencyKey: "MMGS-ORD-9-ATT-1-HEXZ"
  });
  assert.equal(headers.Authorization, "Bearer hxd_test_synthetic_key");
  assert.equal(headers["Idempotency-Key"], "MMGS-ORD-9-ATT-1-HEXZ");
  assert.equal(headers["X-Nonce"], "fixednonce1234");
  assert.match(headers["X-Signature"], /^[0-9a-f]{64}$/);

  const rawBody = JSON.stringify({
    id: "hxd-evt-1",
    event: "order.partially_delivered",
    data: { id: "HXD-99", reference_code: "MMGS-ORD-9-ATT-1-HEXZ", status: "partial" }
  });
  const sig = hmacSha256Hex("hexz_synthetic_whsec", `${now}\n${rawBody}`);
  const parsed = adapter.verifyAndParseWebhook({
    rawBody,
    headers: { "x-timestamp": String(now), "x-signature": `sha256=${sig}` },
    nowSec: now
  });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.status, "Unknown");
});

test("HTTP client retries transient 503 with same Idempotency-Key, does not retry 422, and marks timeout as Unknown", async () => {
  let calls = 0;
  const seenKeys = [];
  const res = await executeSupplierRequest({
    provider: "PACKETUP",
    baseUrl: "https://packetuphub.com",
    method: "POST",
    path: "/v1/orders",
    rawBody: '{"sku":"mlbb-86","quantity":1}',
    idempotencyKey: "idem-retry-1",
    maxRetries: 2,
    baseRetryDelayMs: 10,
    buildHeaders: ({ idempotencyKey }) => ({ "Idempotency-Key": idempotencyKey }),
    fetchImpl: async (_url, opts) => {
      calls += 1;
      seenKeys.push(opts.headers["Idempotency-Key"]);
      if (calls < 3) {
        return { ok: false, status: 503, text: async () => JSON.stringify({ code: "unavailable", detail: "retry me" }) };
      }
      return { ok: true, status: 201, text: async () => JSON.stringify({ id: "ord-1", status: "processing" }) };
    }
  });
  assert.equal(calls, 3);
  assert.deepEqual(seenKeys, ["idem-retry-1", "idem-retry-1", "idem-retry-1"]);
  assert.equal(res.json.id, "ord-1");

  // 422 client error must not retry
  let clientErrCalls = 0;
  await assert.rejects(
    executeSupplierRequest({
      provider: "PACKETUP",
      baseUrl: "https://packetuphub.com",
      method: "POST",
      path: "/v1/orders",
      rawBody: "{}",
      idempotencyKey: "idem-422",
      maxRetries: 2,
      baseRetryDelayMs: 10,
      fetchImpl: async () => {
        clientErrCalls += 1;
        return { ok: false, status: 422, text: async () => JSON.stringify({ code: "wrong_region", detail: "Account in BR" }) };
      }
    }),
    err => err.code === "wrong_region" && err.status === 422 && err.outcome === "Failed"
  );
  assert.equal(clientErrCalls, 1);

  // Timeout must raise SupplierTimeoutError with outcome === "Unknown" (NEVER Completed)
  await assert.rejects(
    executeSupplierRequest({
      provider: "HEXZ",
      baseUrl: "https://distribution.hexzrecargas.com/api/v1",
      method: "POST",
      path: "/orders",
      rawBody: "{}",
      idempotencyKey: "idem-timeout",
      timeoutMs: 60,
      maxRetries: 0,
      fetchImpl: async (_url, opts) => new Promise((_resolve, reject) => {
        opts.signal.addEventListener("abort", () => {
          const e = new Error("aborted");
          e.name = "AbortError";
          reject(e);
        });
      })
    }),
    err => err instanceof SupplierTimeoutError && err.outcome === "Unknown" && err.code === "SUPPLIER_TIMEOUT"
  );
});

test("adapters default to Mock Mode without credentials, block live orders unless opted in, and redact secrets", async () => {
  const puMock = createPacketupAdapter({ env: {} });
  const hxdMock = createHexzAdapter({ env: {} });
  assert.equal(puMock.getMode(), "mock");
  assert.equal(hxdMock.getMode(), "mock");

  // Live mode without SUPPLIER_LIVE_ORDERS_ENABLED=true must refuse order submit
  const puLiveBlocked = createPacketupAdapter({
    env: {
      PACKETUP_MODE: "live",
      PACKETUP_API_KEY: "kh_live_dummy",
      PACKETUP_API_SECRET: "sk_live_dummy"
    }
  });
  await assert.rejects(
    puLiveBlocked.submitOrder({ idempotencyKey: "idem-block", productCode: "mlbb-86", quantity: 1, playerId: "123" }),
    err => err.code === "LIVE_ORDERS_DISABLED"
  );

  // Non-HTTPS URL rejected
  assert.throws(() => validateSupplierBaseUrl("http://packetuphub.com"), err => err.code === "SUPPLIER_CONFIG_INVALID");

  // Secret redaction
  const redacted = sanitizeErrorMessage("Failed with sk_supersecret123 and hxd_live_abc12345");
  assert.ok(!redacted.includes("sk_supersecret123"));
  assert.ok(!redacted.includes("hxd_live_abc12345"));
});

test("assertMockOrSandboxSupplierMode and syncSupplierCatalog reject Live mode before adapter or DB calls", async () => {
  assert.equal(assertMockOrSandboxSupplierMode({ getMode: () => "mock" }, "balance check"), "mock");
  assert.equal(assertMockOrSandboxSupplierMode({ getMode: () => "sandbox" }, "balance check"), "sandbox");

  assert.throws(
    () => assertMockOrSandboxSupplierMode({ getMode: () => "live" }, "balance check"),
    err => err.statusCode === 409 && err.code === "LIVE_SUPPLIER_OPERATIONS_DISABLED"
  );
  assert.throws(
    () => assertMockOrSandboxSupplierMode({ getMode: () => "unknown" }, "player validation"),
    err => err.statusCode === 409 && err.code === "LIVE_SUPPLIER_OPERATIONS_DISABLED"
  );

  let fetchCatalogCalls = 0;
  let poolConnectCalls = 0;
  const spyAdapter = {
    getMode: () => "live",
    fetchCatalog: async () => {
      fetchCatalogCalls += 1;
      throw new Error("fetchCatalog must not be called in Live mode");
    }
  };
  const spyPool = {
    connect: async () => {
      poolConnectCalls += 1;
      throw new Error("pool.connect must not be called in Live mode");
    }
  };

  await assert.rejects(
    syncSupplierCatalog({ pool: spyPool, adapter: spyAdapter, providerId: 1 }),
    err => err.statusCode === 409 && err.code === "LIVE_SUPPLIER_OPERATIONS_DISABLED"
  );
  assert.equal(fetchCatalogCalls, 0);
  assert.equal(poolConnectCalls, 0);
});

test("supplier adapters fail closed when mode is missing or invalid, even with credentials", () => {
  let networkCalls = 0;
  const fetchImpl = async () => {
    networkCalls += 1;
    throw new Error("Unexpected network request in mode-selection test");
  };

  const packetupCredentials = {
    PACKETUP_API_KEY: "kh_live_synthetic",
    PACKETUP_API_SECRET: "sk_live_synthetic"
  };
  assert.equal(createPacketupAdapter({ env: packetupCredentials, fetchImpl }).getMode(), "mock");
  assert.equal(createPacketupAdapter({
    env: { ...packetupCredentials, PACKETUP_MODE: "typo" },
    fetchImpl
  }).getMode(), "mock");
  assert.equal(createPacketupAdapter({
    env: { ...packetupCredentials, PACKETUP_MODE: "sandbox" },
    fetchImpl
  }).getMode(), "sandbox");
  assert.equal(createPacketupAdapter({
    env: { ...packetupCredentials, PACKETUP_MODE: "live" },
    fetchImpl
  }).getMode(), "live");

  const hexzLiveCredentials = {
    HEXZ_API_KEY: "hxd_live_synthetic",
    HEXZ_API_SECRET: "hexz_synthetic_secret"
  };
  assert.equal(createHexzAdapter({ env: hexzLiveCredentials, fetchImpl }).getMode(), "mock");
  assert.equal(createHexzAdapter({
    env: { ...hexzLiveCredentials, HEXZ_MODE: "typo" },
    fetchImpl
  }).getMode(), "mock");
  assert.equal(createHexzAdapter({
    env: { ...hexzLiveCredentials, HEXZ_MODE: "sandbox" },
    fetchImpl
  }).getMode(), "mock", "A live Hexz key must fail closed when Sandbox is selected");
  assert.equal(createHexzAdapter({
    env: { ...hexzLiveCredentials, HEXZ_MODE: "live" },
    fetchImpl
  }).getMode(), "live");

  const hexzTestKey = { HEXZ_API_KEY: "hxd_test_synthetic" };
  assert.equal(createHexzAdapter({ env: hexzTestKey, fetchImpl }).getMode(), "sandbox");
  assert.equal(createHexzAdapter({
    env: { ...hexzTestKey, HEXZ_MODE: "live" },
    fetchImpl
  }).getMode(), "sandbox", "Hexz test keys must never enter Live mode");
  assert.equal(networkCalls, 0);
});

test("HTTP client blocks redirects and oversized supplier responses", async () => {
  let redirectCalls = 0;
  await assert.rejects(
    executeSupplierRequest({
      provider: "PACKETUP",
      baseUrl: "https://packetuphub.com",
      path: "/v1/balance",
      fetchImpl: async (_url, opts) => {
        redirectCalls += 1;
        assert.equal(opts.redirect, "manual");
        return {
          ok: false,
          status: 302,
          headers: { get: () => null },
          text: async () => ""
        };
      }
    }),
    err => err.code === "SUPPLIER_REDIRECT_BLOCKED"
  );
  assert.equal(redirectCalls, 1, "redirect must not be followed");

  await assert.rejects(
    executeSupplierRequest({
      provider: "HEXZ",
      baseUrl: "https://distribution.hexzrecargas.com/api/v1",
      path: "/balance",
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: { get: name => name === "content-length" ? String(2 * 1024 * 1024) : null },
        text: async () => "should not be read"
      })
    }),
    err => err.code === "SUPPLIER_RESPONSE_TOO_LARGE"
  );
});


test("Unknown supplier attempts are not polled automatically", async () => {
  let adapterCalls = 0;
  const pool = {
    query: async () => ({
      rowCount: 1,
      rows: [{ id: 7, order_id: 9, status: "Unknown", supplier_order_id: "supplier-7", provider_code: "PACKETUP" }]
    })
  };
  const result = await pollSupplierAttemptStatus({
    pool,
    registry: {
      getAdapter: () => ({
        getMode: () => "mock",
        getOrderStatus: async () => { adapterCalls += 1; return { status: "Completed" }; }
      })
    },
    orderId: 9,
    attemptId: 7,
    transitionSupplierAttempt: async () => { throw new Error("must not transition"); }
  });
  assert.equal(result.unchanged, true);
  assert.equal(result.attempt.status, "Unknown");
  assert.equal(adapterCalls, 0);
});

test("A stale supplier poll cannot overwrite a newer webhook completion", async () => {
  let transitionCalls = 0;
  const currentAttempt = { id: 7, order_id: 9, status: "Completed", supplier_order_id: "supplier-7" };
  const client = {
    query: async (sql) => {
      if (sql.includes("SELECT * FROM supplier_orders")) return { rowCount: 1, rows: [currentAttempt] };
      if (sql.includes("SELECT status FROM orders")) return { rowCount: 1, rows: [{ status: "Completed" }] };
      return { rowCount: 1, rows: [] };
    },
    release: () => {}
  };
  const pool = {
    query: async () => ({
      rowCount: 1,
      rows: [{ id: 7, order_id: 9, status: "Submitted", supplier_order_id: "supplier-7", provider_code: "PACKETUP" }]
    }),
    connect: async () => client
  };
  const result = await pollSupplierAttemptStatus({
    pool,
    registry: {
      getAdapter: () => ({
        getMode: () => "mock",
        getOrderStatus: async () => ({ status: "Processing", mode: "mock", supplierOrderId: "supplier-7" })
      })
    },
    orderId: 9,
    attemptId: 7,
    transitionSupplierAttempt: async () => { transitionCalls += 1; throw new Error("stale transition must not run"); }
  });
  assert.equal(result.unchanged, true);
  assert.equal(result.attempt.status, "Completed");
  assert.equal(result.order_status, "Completed");
  assert.equal(transitionCalls, 0);
});
