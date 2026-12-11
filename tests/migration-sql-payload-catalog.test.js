"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const inline = require("./fixtures/startup-inline-sql.json");
const helpers = require("./fixtures/startup-helper-sql.json");
const payloads = require("../src/db/migrations/legacy-sql-payloads");

const fixtures = [...inline.fixtures, ...helpers.fixtures];

test("immutable runtime SQL payload catalog contains exactly all 70 frozen fixture IDs", () => {
  assert.equal(inline.fixtureCount, 42);
  assert.equal(helpers.fixtureCount, 28);
  assert.equal(fixtures.length, 70);
  assert.equal(Object.keys(payloads).length, 70);
  assert.deepEqual(Object.keys(payloads).sort(), fixtures.map(item => item.id).sort());
  assert.equal(Object.isFrozen(payloads), true);
});

test("runtime SQL payload catalog preserves every fixture byte length and SHA-256 digest", () => {
  for (const fixture of fixtures) {
    const sql = payloads[fixture.id];
    assert.equal(typeof sql, "string", fixture.id + " payload must exist");
    assert.equal(Buffer.byteLength(sql, "utf8"), fixture.payload.byteLength,
      fixture.id + " UTF-8 byte length changed");
    assert.equal(
      crypto.createHash("sha256").update(sql, "utf8").digest("hex"),
      fixture.payload.sha256,
      fixture.id + " SHA-256 digest changed"
    );
    assert.equal(sql, fixture.payload.sql, fixture.id + " SQL text changed");
  }
});

test("captured startup SQL contains no unreviewed server-side execution or external-effect primitives", () => {
  const forbidden = [
    /\bEXECUTE\b/i,
    /\bCALL\b/i,
    /\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:FUNCTION|PROCEDURE|EXTENSION|TRIGGER|EVENT\s+TRIGGER|RULE)\b/i,
    /\bdblink(?:_exec|_connect|_send_query)?\b/i,
    /\bpg_read_(?:file|binary_file)\b/i,
    /\bpg_ls_dir\b/i,
    /\blo_(?:import|export|create|unlink|truncate|put|write|open|close|lseek|tell|get|read)\b/i,
    /\bpg_(?:cancel_backend|terminate_backend|create_logical_replication_slot|drop_replication_slot|switch_wal|reload_conf|stat_reset|notify|logical_emit_message|replication_origin_[a-z_]+|backup_(?:start|stop)|promote|wal_replay_(?:pause|resume))\b/i,
    /\bpg_sleep\b/i,
    /\b(?:nextval|setval)\s*\(/i
  ];

  for (const fixture of fixtures) {
    const sqlCode = fixture.payload.sql
      .replace(/--[^\n]*/g, " ")
      .replace(/\/\*[\s\S]*?\*\//g, " ")
      .replace(/'(?:''|\\.|[^'])*'/g, "''")
      .replace(/"(?:\"\"|[^"])*"/g, '""');
    for (const pattern of forbidden) {
      assert.doesNotMatch(sqlCode, pattern,
        fixture.id + " must not introduce unreviewed SQL execution or external-effect primitives");
    }
  }
});
