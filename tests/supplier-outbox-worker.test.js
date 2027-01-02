"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createSupplierOutboxWorker,
  parsePayload,
  normalizeCandidates
} = require("../supplier-outbox-worker");

const candidates = [
  {
    providerId: 1,
    providerCode: "HEXZ",
    supplierPackageCode: "hexz-660",
    cost: "7.50"
  },
  {
    providerId: 2,
    providerCode: "PACKETUP",
    supplierPackageCode: "packetup-660",
    cost: "8.00"
  }
];

function makeClient(respond) {
  const calls = [];
  return {
    calls,
    async query(sql, params) {
      const query = String(sql);
      calls.push({ query, params });
      if (query === "BEGIN" || query === "COMMIT" || query === "ROLLBACK") {
        return { rowCount: 0, rows: [] };
      }
      return respond(query, params);
    },
    release() {}
  };
}

function makePool(clients) {
  return {
    async connect() {
      const client = clients.shift();
      if (!client) throw new Error("No mock database client left");
      return client;
    }
  };
}

function preparedClient() {
  return makeClient(query => {
    if (query.includes("SELECT id,player_id,server_id,status FROM orders")) {
      return { rowCount: 1, rows: [{ id: 42, player_id: "player-123", server_id: "zone-1", status: "Pending" }] };
    }
    if (query.includes("SELECT id,provider_id,status,last_error,idempotency_key FROM supplier_orders")) {
      return { rowCount: 0, rows: [] };
    }
    if (query.includes("MAX(attempt_number)")) {
      return { rowCount: 1, rows: [{ next_attempt: 1 }] };
    }
    if (query.includes("INSERT INTO supplier_orders")) {
      return { rowCount: 1, rows: [{ id: 99 }] };
    }
    throw new Error("Unexpected prepare query: " + query);
  });
}

function settledClient(status) {
  return makeClient(query => {
    if (query.includes("UPDATE supplier_orders")) {
      return { rowCount: 1, rows: [{ id: 99 }] };
    }
    if (query.includes("UPDATE orders SET status='Processing'")) {
      return { rowCount: 1, rows: [{ id: 42 }] };
    }
    if (query.includes("UPDATE supplier_order_outbox")) {
      return { rowCount: 1, rows: [{ id: 7, order_id: 42, status, supplier_order_id: "pkt-42" }] };
    }
    throw new Error("Unexpected settle query: " + query);
  });
}

function unknownClient() {
  return makeClient(query => {
    if (query.includes("UPDATE supplier_orders")) return { rowCount: 1, rows: [{ id: 99 }] };
    if (query.includes("UPDATE supplier_order_outbox")) return { rowCount: 1, rows: [{ id: 7, status: "Unknown" }] };
    throw new Error("Unexpected unknown query: " + query);
  });
}

function failedClient(attemptRows = [{ provider_id: 2, status: "Failed", last_error: "INVALID_SKU (HTTP 400)" }]) {
  return makeClient(query => {
    if (query.includes("UPDATE supplier_orders")) return { rowCount: 1, rows: [{ id: 99 }] };
    if (query.includes("SELECT provider_id,status,last_error FROM supplier_orders")) {
      return { rowCount: attemptRows.length, rows: attemptRows };
    }
    if (query.includes("UPDATE supplier_order_outbox")) {
      return { rowCount: 1, rows: [{ id: 7, order_id: 42, status: "Pending", attempts: 1, max_attempts: 5 }] };
    }
    throw new Error("Unexpected failure query: " + query);
  });
}

function job(payload = { orderId: 42, suppliers: candidates }, attempts = 1, maxAttempts = 5) {
  return { id: 7, order_id: 42, payload, lease_owner: "worker-1", attempts, max_attempts: maxAttempts };
}

test("worker payload parser validates order and supplier list", () => {
  assert.deepEqual(parsePayload({ orderId: 42, suppliers: candidates }).orderId, 42);
  assert.throws(() => parsePayload({ orderId: "bad", suppliers: [] }), /PAYLOAD_INVALID/);
  assert.deepEqual(
    normalizeCandidates(candidates, { PACKETUP: { createOrder() {} } }).map(x => x.providerCode),
    ["PACKETUP"]
  );
});

test("worker submits to the cheapest configured provider and settles atomically", async () => {
  const prepare = preparedClient();
  const settle = settledClient("Completed");
  const pool = makePool([prepare, settle]);
  let apiArgs;
  const worker = createSupplierOutboxWorker({
    pool,
    workerId: "worker-1",
    clients: {
      PACKETUP: {
        async createOrder(args) {
          apiArgs = args;
          return { id: "pkt-42", status: "processing" };
        }
      }
    },
    claim: async () => job()
  });

  const result = await worker.runOnce();
  assert.equal(result.status, "submitted");
  assert.equal(result.providerCode, "PACKETUP");
  assert.equal(result.supplierOrderId, "pkt-42");
  assert.deepEqual(apiArgs, {
    sku: "packetup-660",
    quantity: 1,
    uid: "player-123",
    zone: "zone-1",
    idempotencyKey: "mmgs-42-2",
    maxUnitPrice: "8.00"
  });
  assert.ok(prepare.calls.some(x => x.query.includes("INSERT INTO supplier_orders")));
  assert.ok(settle.calls.some(x => x.query.includes("UPDATE supplier_order_outbox")));
});

test("ambiguous network outcome is quarantined and never retried", async () => {
  const prepare = preparedClient();
  const settle = unknownClient();
  const pool = makePool([prepare, settle]);
  const worker = createSupplierOutboxWorker({
    pool,
    workerId: "worker-1",
    clients: {
      PACKETUP: {
        async createOrder() {
          const error = new Error("timeout");
          error.code = "PACKETUP_NETWORK_ERROR";
          error.outcomeUnknown = true;
          throw error;
        }
      }
    },
    claim: async () => job()
  });

  const result = await worker.runOnce();
  assert.equal(result.status, "unknown");
  assert.ok(settle.calls.some(x => x.query.includes("status='Unknown'")));
  assert.ok(settle.calls.some(x => x.query.includes("attempts=GREATEST(attempts,1)")));
});

test("definitive provider rejection marks attempt failed and schedules next supplier", async () => {
  const prepare = preparedClient();
  const settle = failedClient();
  const pool = makePool([prepare, settle]);
  const worker = createSupplierOutboxWorker({
    pool,
    workerId: "worker-1",
    clients: {
      PACKETUP: {
        async createOrder() {
          const error = new Error("invalid sku");
          error.code = "INVALID_SKU";
          error.status = 400;
          error.outcomeUnknown = false;
          error.retryAfterSeconds = 2;
          throw error;
        }
      }
    },
    claim: async () => job({ orderId: 42, suppliers: [candidates[1]] })
  });

  const result = await worker.runOnce();
  assert.equal(result.status, "retry_scheduled");
  assert.ok(settle.calls.some(x => x.query.includes("SET status=CASE WHEN $3 THEN 'Pending' ELSE 'Failed' END")));
  const retry = settle.calls.find(x => x.query.includes("available_at=NOW()"));
  assert.equal(retry.params[2], 2, "worker should honor the supplier Retry-After header");
});

test("exhausted 429 retry budget advances to the next supplier", async () => {
  const prepare = makeClient(query => {
    if (query.includes("SELECT id,player_id,server_id,status FROM orders")) {
      return { rowCount: 1, rows: [{ id: 42, player_id: "player-123", server_id: null, status: "Pending" }] };
    }
    if (query.includes("SELECT id,provider_id,status,last_error,idempotency_key FROM supplier_orders")) {
      return { rowCount: 1, rows: [{
        id: 99, provider_id: 2, status: "Pending",
        last_error: "PACKETUP_RATE_LIMITED (HTTP 429)",
        idempotency_key: "mmgs-42-2"
      }] };
    }
    if (query.includes("UPDATE supplier_orders SET status='Failed'")) return { rowCount: 1, rows: [] };
    if (query.includes("MAX(attempt_number)")) return { rowCount: 1, rows: [{ next_attempt: 2 }] };
    if (query.includes("INSERT INTO supplier_orders")) return { rowCount: 1, rows: [{ id: 100 }] };
    throw new Error("Unexpected capped rate-limit preparation query: " + query);
  });
  const settle = settledClient("Completed");
  const pool = makePool([prepare, settle]);
  let submittedSku;
  const worker = createSupplierOutboxWorker({
    pool,
    workerId: "worker-1",
    clients: {
      HEXZ: { async createOrder(args) { submittedSku = args.sku; return { id: "hexz-42" }; } },
      PACKETUP: { async createOrder() { throw new Error("expired rate limit must not be retried"); } }
    },
    claim: async () => job({
      orderId: 42,
      suppliers: [candidates[1], candidates[0]]
    }, 5, 5)
  });

  const result = await worker.runOnce();
  assert.equal(result.status, "submitted");
  assert.equal(submittedSku, "hexz-660");
  assert.ok(prepare.calls.some(call => call.query.includes("UPDATE supplier_orders SET status='Failed'")));
});

test("retry cap does not refund while another supplier candidate remains", async () => {
  const prepare = preparedClient();
  const settle = failedClient([
    { provider_id: 1, status: "Failed", last_error: "INVALID_SKU (HTTP 400)" }
  ]);
  const pool = makePool([prepare, settle]);
  const worker = createSupplierOutboxWorker({
    pool,
    workerId: "worker-1",
    clients: {
      HEXZ: {
        async createOrder() {
          const error = new Error("invalid sku");
          error.code = "INVALID_SKU";
          error.status = 400;
          error.outcomeUnknown = false;
          throw error;
        }
      },
      PACKETUP: { async createOrder() { return { id: "pkt-42" }; } }
    },
    claim: async () => job()
  });

  const result = await worker.runOnce();
  assert.equal(result.status, "retry_scheduled");
  const retry = settle.calls.find(call => call.query.includes("available_at=NOW()"));
  assert.equal(retry.params[4], true, "remaining supplier must override the outbox retry cap");
  assert.equal(settle.calls.some(call => call.query.includes("INSERT INTO order_refund_ledger")), false);
});

test("HTTP 429 retries the same supplier attempt with the same idempotency key after Retry-After", async () => {
  const prepare = makeClient(query => {
    if (query.includes("SELECT id,player_id,server_id,status FROM orders")) {
      return { rowCount: 1, rows: [{ id: 42, player_id: "player-123", server_id: null, status: "Pending" }] };
    }
    if (query.includes("SELECT id,provider_id,status,last_error,idempotency_key FROM supplier_orders")) {
      return { rowCount: 1, rows: [{
        id: 99, provider_id: 2, status: "Pending",
        last_error: "PACKETUP_RATE_LIMITED (HTTP 429)",
        idempotency_key: "mmgs-42-2"
      }] };
    }
    if (query.includes("UPDATE supplier_orders") && query.includes("RETURNING id,idempotency_key")) {
      return { rowCount: 1, rows: [{ id: 99, idempotency_key: "mmgs-42-2" }] };
    }
    throw new Error("Unexpected retry preparation query: " + query);
  });
  const settle = failedClient([{
    provider_id: 2, status: "Pending",
    last_error: "PACKETUP_RATE_LIMITED (HTTP 429)"
  }]);
  const pool = makePool([prepare, settle]);
  let apiArgs;
  const worker = createSupplierOutboxWorker({
    pool,
    workerId: "worker-1",
    clients: {
      PACKETUP: {
        async createOrder(args) {
          apiArgs = args;
          const error = new Error("rate limited");
          error.code = "PACKETUP_RATE_LIMITED";
          error.status = 429;
          error.outcomeUnknown = false;
          error.retryAfterSeconds = 7;
          throw error;
        }
      }
    },
    claim: async () => job({ orderId: 42, suppliers: [candidates[1]] })
  });
  const result = await worker.runOnce();
  assert.equal(result.status, "retry_scheduled");
  assert.equal(apiArgs.idempotencyKey, "mmgs-42-2");
  assert.equal(apiArgs.maxUnitPrice, "8.00");
  assert.equal(prepare.calls.some(call => call.query.includes("INSERT INTO supplier_orders")), false);
  assert.ok(prepare.calls.some(call => call.query.includes("attempts=attempts+1")));
  const retry = settle.calls.find(call => call.query.includes("available_at=NOW()"));
  assert.equal(retry.params[2], 7);
});

test("worker does not call a supplier when no configured candidate remains", async () => {
  const prepare = makeClient(query => {
    if (query.includes("SELECT id,player_id,server_id,status FROM orders")) {
      return { rowCount: 1, rows: [{ id: 42, player_id: "player-123", server_id: null, status: "Pending" }] };
    }
    if (query.includes("SELECT id,provider_id,status,last_error,idempotency_key FROM supplier_orders")) return { rowCount: 0, rows: [] };
    if (query.includes("UPDATE supplier_order_outbox")) return { rowCount: 1, rows: [{ id: 7, status: "Failed" }] };
    if (query.includes("SELECT id,customer_id,price,status FROM orders")) {
      return { rowCount: 1, rows: [{ id: 42, customer_id: 5, price: "12000", status: "Pending" }] };
    }
    if (query.includes("SELECT id,status,last_error FROM supplier_orders")) return { rowCount: 0, rows: [] };
    if (query.includes("INSERT INTO order_refund_ledger")) return { rowCount: 1, rows: [{ order_id: 42 }] };
    if (query.includes("INSERT INTO wallets")) return { rowCount: 1, rows: [] };
    if (query.includes("UPDATE wallets SET balance=balance+$1")) return { rowCount: 1, rows: [{ balance: "17000" }] };
    if (query.includes("INSERT INTO wallet_transactions")) return { rowCount: 1, rows: [{ id: 123 }] };
    if (query.includes("UPDATE order_refund_ledger SET")) return { rowCount: 1, rows: [] };
    if (query.includes("UPDATE orders SET status='Rejected'")) return { rowCount: 1, rows: [] };
    throw new Error("Unexpected query: " + query);
  });
  const worker = createSupplierOutboxWorker({
    pool: makePool([prepare]),
    workerId: "worker-1",
    clients: {},
    claim: async () => job()
  });
  const result = await worker.runOnce();
  assert.equal(result.status, "failed");
  assert.equal(result.refundStatus, "refunded");
  assert.equal(prepare.calls.some(x => x.query.includes("INSERT INTO order_refund_ledger")), true);
  assert.equal(prepare.calls.some(x => x.query.includes("INSERT INTO wallet_transactions")), true);
  assert.equal(prepare.calls.some(x => x.query.includes("UPDATE orders SET status='Rejected'")), true);
});

test("idle worker does not open a database transaction", async () => {
  const worker = createSupplierOutboxWorker({
    pool: { connect: async () => { throw new Error("should not connect"); } },
    workerId: "worker-1",
    clients: {},
    claim: async () => null
  });
  assert.deepEqual(await worker.runOnce(), { status: "idle" });
});

test("a requeued job with an unresolved earlier provider can never submit to another adapter", async () => {
  for(const status of ["Submitted","Processing","Unknown","Completed","Pending"]){
    const prepare=makeClient(query=>{
      if(query.includes("SELECT id,player_id,server_id,status FROM orders"))return {rowCount:1,rows:[{id:42,player_id:"player",server_id:"zone",status:"Processing"}]};
      if(query.includes("SELECT id,provider_id,status,last_error,idempotency_key FROM supplier_orders"))return {rowCount:1,rows:[{id:99,provider_id:2,status,last_error:null,idempotency_key:"mmgs-42-2"}]};
      if(query.includes("UPDATE supplier_order_outbox")&&query.includes("status='Unknown'"))return {rowCount:1,rows:[{id:7,status:"Unknown",order_id:42}]};
      throw new Error("Unexpected query: "+query);
    });
    let submissions=0;
    const client={async createOrder(){submissions++;throw new Error("must never submit");}};
    const worker=createSupplierOutboxWorker({pool:makePool([prepare]),workerId:"worker-1",clients:{PACKETUP:client,HEXZ:client},claim:async()=>job()});
    const result=await worker.runOnce();
    assert.equal(result.status,"unknown",status);
    assert.equal(result.reason,"prior_attempt_requires_reconciliation",status);
    assert.equal(submissions,0,status);
    assert.equal(prepare.calls.some(x=>x.query.includes("INSERT INTO supplier_orders")),false,status);
  }
});

test("worker advances from definitively failed primary to the unattempted configured backup",async()=>{
 const prepare=makeClient(query=>{
   if(query.includes("SELECT id,player_id,server_id,status FROM orders"))return {rowCount:1,rows:[{id:42,player_id:"player",server_id:"zone",status:"Processing"}]};
   if(query.includes("SELECT id,provider_id,status,last_error,idempotency_key FROM supplier_orders"))return {rowCount:1,rows:[{id:99,provider_id:2,status:"Failed",last_error:"ORDER_FAILED",idempotency_key:"mmgs-42-2"}]};
   if(query.includes("MAX(attempt_number)"))return {rowCount:1,rows:[{next_attempt:2}]};
   if(query.includes("INSERT INTO supplier_orders"))return {rowCount:1,rows:[{id:100}]};
   throw Error("Unexpected query "+query);
 });
 const calls=[];const worker=createSupplierOutboxWorker({pool:makePool([prepare,settledClient("Completed")]),workerId:"worker-1",clients:{PACKETUP:{async createOrder(){throw Error("primary must not be retried")}},HEXZ:{async createOrder(args){calls.push(args);return {id:"hexz-42"}}}},claim:async()=>job({orderId:42,suppliers:[candidates[1],candidates[0]]})});
 const result=await worker.runOnce();
 assert.equal(result.providerCode,"HEXZ");assert.equal(calls.length,1);assert.equal(calls[0].idempotencyKey,"mmgs-42-1");
});
