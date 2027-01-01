"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { Pool } = require("pg");
const fixtures = require("./fixtures/startup-helper-sql.json");
const callbacks = require("../src/db/migrations/legacy-helper-callbacks");

const cases = [
  {
    name: "supplier outbox",
    run: callbacks.applySupplierOutboxMigration,
    ids: ["OUT-001", "OUT-002", "OUT-003"]
  },
  {
    name: "PacketUP webhook inbox",
    run: callbacks.applyPacketUpWebhookInboxMigration,
    ids: ["PWI-001", "PWI-002"]
  },
  {
    name: "wallet",
    run: callbacks.applyWalletMigration,
    ids: Array.from({ length: 16 }, (_, index) => "WAL-" + String(index + 1).padStart(3, "0")),
    prefix: ["SELECT pg_advisory_xact_lock(74125,1)"]
  },
  {
    name: "proof retention",
    run: callbacks.applyProofRetentionMigration,
    ids: Array.from({ length: 5 }, (_, index) => "PRT-" + String(index + 1).padStart(3, "0"))
  },
  {
    name: "order refund ledger",
    run: callbacks.applyOrderRefundLedgerMigration,
    ids: ["ORF-001", "ORF-002"]
  }
];

function expectedSql(ids) {
  return ids.map(id => {
    const fixture = fixtures.fixtures.find(item => item.id === id);
    assert.ok(fixture, "missing SQL fixture " + id);
    return fixture.payload.sql;
  });
}

for (const item of cases) {
  test(item.name + " callback executes the exact frozen SQL payloads on the supplied client", async () => {
    const calls = [];
    const client = {
      release() {},
      async query(sql) {
        calls.push(sql);
        return { rowCount: 0, rows: [] };
      }
    };
    await item.run(client);
    assert.deepEqual(calls, [...(item.prefix || []), ...expectedSql(item.ids)]);
    assert.equal(calls.some(sql => /^\s*(?:BEGIN|COMMIT|ROLLBACK)\b/i.test(sql)), false,
      "transaction ownership belongs to the migration runner");
  });
}

test("wallet schema callback preserves the existing transaction-scoped lock before wallet SQL", async () => {
  const calls = [];
  await callbacks.applyWalletMigration({
    release() {},
    async query(sql) {
      calls.push(sql);
      return { rowCount: 0, rows: [] };
    }
  });
  assert.equal(calls[0], "SELECT pg_advisory_xact_lock(74125,1)");
  assert.deepEqual(calls.slice(1), expectedSql(cases.find(item => item.name === "wallet").ids));
});

test("callbacks require a caller-owned query client and never acquire or release a pool", async () => {
  for (const item of cases) {
    await assert.rejects(item.run({
      async query() { throw new Error("a pool must not be accepted as a transaction client"); },
      connect() {},
      end() {}
    }), {
      name: "TypeError",
      message: "A checked-out PostgreSQL client with query() and release() is required"
    });
  }
  for (const item of cases) {
    await assert.rejects(item.run(null), {
      name: "TypeError",
      message: "A checked-out PostgreSQL client with query() and release() is required"
    });
  }
  const calls = [];
  const client = {
    connect() { throw new Error("callback must not acquire a connection"); },
    release() { throw new Error("callback must not release a connection"); },
    async query(sql) {
      calls.push(sql);
      return { rowCount: 0, rows: [] };
    }
  };
  await callbacks.applySupplierOutboxMigration(client);
  assert.equal(calls.length, 3);
});

test("a callback stops immediately when a supplied-client statement fails", async () => {
  const calls = [];
  await assert.rejects(
    callbacks.applyProofRetentionMigration({
      release() {},
      async query(sql) {
        calls.push(sql);
        if (calls.length === 2) throw new Error("injected statement failure");
        return { rowCount: 0, rows: [] };
      }
    }),
    /injected statement failure/
  );
  assert.equal(calls.length, 2);
});


test("helper migration callbacks import no operational cleanup, supplier, or refund executors", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const source = fs.readFileSync(
    path.join(__dirname, "../src/db/migrations/legacy-helper-callbacks.js"),
    "utf8"
  );
  const imports = [...source.matchAll(/require\(["']([^"']+)["']\)/g)].map(match => match[1]);
  assert.deepEqual(imports, ["./legacy-sql-payloads"]);
  for (const forbidden of [
    "scheduleDepositProofCleanup",
    "drainProofDeletionOutbox",
    "storage.delete",
    "createPacketUpClient",
    "processNextPacketUpWebhookEvent",
    "claimNextSupplierJob",
    "refundOrderOnce",
    "finalizeFailedSupplierOrder",
    "module.require",
    "import(",
    "process.",
    "fetch(",
    "http.request",
    "https.request",
    "child_process",
    "node:fs",
    "setTimeout(",
    "setInterval(",
    "unlink(",
    "storage.delete"
  ]) {
    assert.equal(source.includes(forbidden), false, "migration callback must not import or call " + forbidden);
  }
});


test("all helper callbacks use only the supplied query capability and cannot reach operational client APIs", async () => {
  for (const item of cases) {
    const accessed = [];
    const statements = [];
    let releaseCalls = 0;
    const query = async sql => {
      statements.push(sql);
      return { rowCount: 0, rows: [] };
    };
    const client = new Proxy({ query, release() { releaseCalls += 1; } }, {
      get(target, property, receiver) {
        accessed.push(String(property));
        if (property !== "query" && property !== "release") {
          throw new Error("prohibited client capability accessed: " + String(property));
        }
        return Reflect.get(target, property, receiver);
      },
      set(_target, property) {
        throw new Error("callback must not mutate client capability: " + String(property));
      },
      defineProperty(_target, property) {
        throw new Error("callback must not extend client capability: " + String(property));
      },
      deleteProperty(_target, property) {
        throw new Error("callback must not remove client capability: " + String(property));
      }
    });

    await item.run(client);
    assert.ok(accessed.length > 0, item.name + " must use the supplied query capability");
    assert.equal(accessed.every(property => property === "query" || property === "release"), true,
      item.name + " must not inspect or invoke connection, pool, network, filesystem, timer, or storage APIs");
    assert.equal(statements.length, (item.prefix || []).length + item.ids.length);
    assert.equal(releaseCalls, 0, item.name + " must not release the caller-owned connection");
  }
});

test("every helper callback stops at each possible failed statement position", async () => {
  for (const item of cases) {
    const total = (item.prefix || []).length + item.ids.length;
    for (let failAt = 1; failAt <= total; failAt += 1) {
      let calls = 0;
      await assert.rejects(item.run({
        release() {},
        async query() {
          calls += 1;
          if (calls === failAt) throw new Error("injected failure at statement " + failAt);
          return { rowCount: 0, rows: [] };
        }
      }), new RegExp("injected failure at statement " + failAt));
      assert.equal(calls, failAt, item.name + " must stop immediately at failed statement " + failAt);
    }
  }
});

test("actual pg.Pool objects are rejected before they can dispatch per-query connections", async () => {
  const pool = new Pool({ connectionString: "postgres://unused.invalid/unused" });
  try {
    for (const item of cases) {
      await assert.rejects(item.run(pool), {
        name: "TypeError",
        message: "A checked-out PostgreSQL client with query() and release() is required"
      });
    }
  } finally {
    await pool.end();
  }
});
