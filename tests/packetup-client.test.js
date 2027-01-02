"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  PacketUpApiError,
  createSignature,
  createPacketUpClient,
  normalizeUsdCeiling
} = require("../suppliers/packetup-client");

function response(status, body) {
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => typeof body === "string" ? body : JSON.stringify(body)
  };
}

test("PacketUP HMAC-SHA256 signature matches the published test vector", () => {
  const body = '{"sku":"pubg-660","quantity":1,"uid":"5123456789"}';
  assert.equal(
    createSignature({
      secret: "sk_example",
      timestamp: "1793088000",
      method: "POST",
      path: "/v1/orders",
      bodyText: body,
      idempotencyKey: "shop-58213"
    }),
    "d2c0d0811a93df7401fa5a02a7e2817450ccaeeb43cc68c04b79c25491f1dc56"
  );
});

test("createOrder signs and sends the exact JSON bytes with a stable idempotency key", async () => {
  let captured;
  const client = createPacketUpClient({
    apiKey: "kh_test",
    secret: "sk_test",
    now: () => 1793088000000,
    fetchImpl: async (url, options) => {
      captured = { url: String(url), options };
      return response(201, { id: "order-123", status: "processing" });
    }
  });

  const result = await client.createOrder({
    sku: "pubg-660",
    quantity: 1,
    uid: "5123456789",
    idempotencyKey: "store-order-42"
  });

  assert.deepEqual(result, { id: "order-123", status: "processing" });
  assert.equal(captured.url, "https://packetuphub.com/v1/orders");
  assert.equal(captured.options.method, "POST");
  assert.equal(captured.options.body, '{"sku":"pubg-660","quantity":1,"uid":"5123456789"}');
  assert.equal(captured.options.headers["X-Api-Key"], "kh_test");
  assert.equal(captured.options.headers["X-Timestamp"], "1793088000");
  assert.equal(captured.options.headers["Idempotency-Key"], "store-order-42");
  assert.equal(
    captured.options.headers["X-Signature"],
    createSignature({
      secret: "sk_test",
      timestamp: "1793088000",
      method: "POST",
      path: "/v1/orders",
      bodyText: captured.options.body,
      idempotencyKey: "store-order-42"
    })
  );
});

test("GET requests sign the empty body and do not send a body", async () => {
  let captured;
  const client = createPacketUpClient({
    apiKey: "kh_test",
    secret: "sk_test",
    now: () => 1793088000000,
    fetchImpl: async (url, options) => {
      captured = { url: String(url), options };
      return response(200, { balance: "12.34" });
    }
  });

  assert.deepEqual(await client.getBalance(), { balance: "12.34" });
  assert.equal(captured.url, "https://packetuphub.com/v1/balance");
  assert.equal(captured.options.body, undefined);
  assert.equal(captured.options.headers["Content-Type"], undefined);
  assert.equal(
    captured.options.headers["X-Signature"],
    createSignature({
      secret: "sk_test",
      timestamp: "1793088000",
      method: "GET",
      path: "/v1/balance"
    })
  );
});

test("the client never retries an order automatically after an uncertain network failure", async () => {
  let calls = 0;
  const client = createPacketUpClient({
    apiKey: "kh_test",
    secret: "sk_test",
    fetchImpl: async () => {
      calls += 1;
      throw new Error("socket reset");
    }
  });

  await assert.rejects(
    client.createOrder({ sku: "pubg-660", quantity: 1, idempotencyKey: "order-42" }),
    error => error instanceof PacketUpApiError &&
      error.code === "PACKETUP_NETWORK_ERROR" &&
      error.outcomeUnknown === true
  );
  assert.equal(calls, 1);
});

test("API 409 is returned as a definitive idempotency conflict", async () => {
  const client = createPacketUpClient({
    apiKey: "kh_test",
    secret: "sk_test",
    fetchImpl: async () => response(409, { code: "idempotency_conflict", detail: "Different order data" })
  });

  await assert.rejects(
    client.createOrder({ sku: "pubg-660", quantity: 1, idempotencyKey: "order-42" }),
    error => error instanceof PacketUpApiError &&
      error.status === 409 &&
      error.code === "idempotency_conflict" &&
      error.outcomeUnknown === false
  );
});

test("rate limits expose a bounded Retry-After delay without marking order outcome unknown", async () => {
  const client = createPacketUpClient({
    apiKey: "kh_test",
    secret: "sk_test",
    fetchImpl: async () => ({
      ...response(429, { code: "rate_limited" }),
      headers: { get: name => name.toLowerCase() === "retry-after" ? "2" : null }
    })
  });

  await assert.rejects(
    client.createOrder({ sku: "pubg-660", quantity: 1, idempotencyKey: "order-42" }),
    error => error instanceof PacketUpApiError &&
      error.status === 429 &&
      error.outcomeUnknown === false &&
      error.retryAfterSeconds === 2
  );
});

test("invalid or excessive Retry-After values are ignored", async () => {
  const client = createPacketUpClient({
    apiKey: "kh_test",
    secret: "sk_test",
    fetchImpl: async () => ({
      ...response(429, { code: "rate_limited" }),
      headers: { get: name => name.toLowerCase() === "retry-after" ? "99999" : null }
    })
  });
  await assert.rejects(
    client.createOrder({ sku: "pubg-660", quantity: 1, idempotencyKey: "order-43" }),
    error => error instanceof PacketUpApiError && error.retryAfterSeconds === null
  );
});

test("server errors on an order are marked outcome-unknown for reconciliation", async () => {
  const client = createPacketUpClient({
    apiKey: "kh_test",
    secret: "sk_test",
    fetchImpl: async () => response(503, { code: "internal_error" })
  });

  await assert.rejects(
    client.createOrder({ sku: "pubg-660", quantity: 1, idempotencyKey: "order-42" }),
    error => error instanceof PacketUpApiError &&
      error.status === 503 &&
      error.outcomeUnknown === true
  );
});

test("order lookup safely encodes the supplier order ID", async () => {
  let requestedUrl;
  const client = createPacketUpClient({
    apiKey: "kh_test",
    secret: "sk_test",
    fetchImpl: async url => {
      requestedUrl = String(url);
      return response(200, { id: "id/with space", status: "processing" });
    }
  });

  await client.getOrder("id/with space");
  assert.equal(requestedUrl, "https://packetuphub.com/v1/orders/id%2Fwith%20space");
  assert.throws(() => client.getOrder(undefined), /orderId/);
});

test("streaming responses are cancelled as soon as they exceed the 1 MiB limit", async () => {
  let cancelled = false;
  let reads = 0;
  const client = createPacketUpClient({
    apiKey: "kh_test",
    secret: "sk_test",
    fetchImpl: async () => ({
      status: 200,
      ok: true,
      headers: { get: () => null },
      body: {
        getReader() {
          return {
            async read() {
              reads += 1;
              return { done: false, value: Buffer.alloc(600 * 1024) };
            },
            async cancel() { cancelled = true; },
            releaseLock() {}
          };
        }
      }
    })
  });

  await assert.rejects(
    client.getOrder("order-42"),
    error => error instanceof PacketUpApiError && error.code === "PACKETUP_RESPONSE_TOO_LARGE"
  );
  assert.equal(cancelled, true);
  assert.equal(reads, 2);
});

test("invalid credentials, non-HTTPS URLs, and invalid order payloads are rejected", () => {
  assert.throws(() => createPacketUpClient({ apiKey: "", secret: "secret" }), /apiKey/);
  assert.throws(() => createPacketUpClient({
    apiKey: "kh_test",
    secret: "sk_test",
    baseUrl: "http://packetuphub.com"
  }), /HTTPS/);

  const client = createPacketUpClient({ apiKey: "kh_test", secret: "sk_test" });
  assert.throws(() => client.createOrder({
    sku: "pubg-660",
    quantity: 0,
    idempotencyKey: "order-42"
  }), /quantity/);
  assert.throws(() => client.createOrder({
    sku: "pubg-660",
    quantity: 1,
    idempotencyKey: ""
  }), /idempotencyKey/);
});


test("supplier price limit stays exact, including six decimals and trailing zeros",()=>{
  assert.equal(normalizeUsdCeiling("0.90500100"), "0.905001");
  assert.equal(normalizeUsdCeiling("8.0000"), "8.00");
  for(const invalid of ["0.000000", "1.00000001", "NaN", "-1.00", 0.9]) assert.throws(()=>normalizeUsdCeiling(invalid));
});
test("PacketUP createOrder sends signed max_unit_price and refuses an invalid cap before network",async()=>{
 let requests=[];const client=createPacketUpClient({apiKey:"kh_test",secret:"sk_test",fetchImpl:async(url,opts)=>{requests.push(opts);return response(201,{id:"test-order"})}});
 await client.createOrder({sku:"test-sku",quantity:1,uid:"1234",zone:"5",idempotencyKey:"test-cap-key",maxUnitPrice:"0.90500100"});
 assert.deepEqual(JSON.parse(requests[0].body),{sku:"test-sku",quantity:1,uid:"1234",zone:"5",max_unit_price:"0.905001"});
 assert.throws(()=>client.createOrder({sku:"test-sku",quantity:1,idempotencyKey:"bad-cap",maxUnitPrice:"0.000000"}));
 assert.equal(requests.length,1);
});

test("full successful read-only catalog may exceed 1 MiB; ordinary endpoints may not", async () => {
  const full = JSON.stringify({ products: Array.from({length: 5608}, (_,i) => ({sku:"sku-"+i, description:"x".repeat(300)})) });
  assert.ok(Buffer.byteLength(full) > 1024*1024);
  const client = createPacketUpClient({apiKey:"kh_test", secret:"sk_test", fetchImpl: async () => new Response(full, {status:200})});
  assert.equal((await client.getProducts()).products.length, 5608);
  await assert.rejects(client.getBalance(), e => e.code === "PACKETUP_RESPONSE_TOO_LARGE" && !e.outcomeUnknown);
  await assert.rejects(client.createOrder({sku:"sku-1", quantity:1, idempotencyKey:"test-only"}), e => e.code === "PACKETUP_RESPONSE_TOO_LARGE" && e.outcomeUnknown);
});

test("catalog is capped at 16 MiB even when content-length is absent", async () => {
  let reads=0, cancelled=false;
  const client=createPacketUpClient({apiKey:"kh_test",secret:"sk_test",fetchImpl:async()=>({
    status:200,ok:true,headers:{get:()=>null},body:{getReader:()=>({
      read:async()=>{reads++;return {done:false,value:Buffer.alloc(1024*1024)}},
      cancel:async()=>{cancelled=true},releaseLock(){}
    })}
  })});
  await assert.rejects(client.getProducts(),e=>e.code==="PACKETUP_RESPONSE_TOO_LARGE" && !e.outcomeUnknown);
  assert.equal(reads,17);
  assert.equal(cancelled,true);
});

test("only successful catalog gets a larger declared-length limit",async()=>{
  let consumed=false;
  const client=createPacketUpClient({apiKey:"kh_test",secret:"sk_test",fetchImpl:async()=>({
    status:503,ok:false,headers:{get:key=>key==="content-length"?String(2*1024*1024):null},
    text:async()=>{consumed=true;return "{}"}
  })});
  await assert.rejects(client.getProducts(), e=>e.code==="PACKETUP_RESPONSE_TOO_LARGE" && !e.outcomeUnknown);
  assert.equal(consumed,false);
});
