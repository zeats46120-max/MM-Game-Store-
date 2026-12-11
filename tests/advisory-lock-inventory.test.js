"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");

function listSourceFiles(directory, relative = "") {
  const files = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === "node_modules" ||
        entry.name === "safety-backup" || entry.name === "tests") continue;
    const absolute = path.join(directory, entry.name);
    const childRelative = path.join(relative, entry.name);
    if (entry.isDirectory()) {
      files.push(...listSourceFiles(absolute, childRelative));
    } else if (/\.(?:js|cjs|mjs|ts|tsx|sql|sh)$/.test(entry.name)) {
      files.push({ absolute, relative: childRelative.split(path.sep).join("/") });
    }
  }
  return files;
}

test("production source advisory locks match the reviewed fixed inventory", () => {
  const files = listSourceFiles(root);
  const source = new Map(files.map(file => [
    file.relative,
    fs.readFileSync(file.absolute, "utf8")
  ]));

  const allowed = [
    {
      file: "server.pg.js",
      pattern: /pg_advisory_xact_lock\s*\(\s*74124\s*,\s*1\s*\)/g,
      count: 11
    },
    {
      file: "server.pg.js",
      pattern: /pg_advisory_xact_lock\s*\(\s*74123\s*,\s*\$1::int\s*\)/g,
      count: 1
    },
    {
      file: "server.pg.js",
      pattern: /pg_advisory_xact_lock\s*\(\s*74125\s*,\s*hashtext\s*\(\s*\$1\s*\)\s*\)/g,
      count: 1
    },
    {
      file: "wallet-migrations.js",
      pattern: /pg_advisory_xact_lock\s*\(\s*74125\s*,\s*1\s*\)/g,
      count: 1
    },
    {
      file: "src/db/migrations/legacy-helper-callbacks.js",
      pattern: /pg_advisory_xact_lock\s*\(\s*74125\s*,\s*1\s*\)/g,
      count: 1
    },
    {
      file: "proof-storage/reference-lock.js",
      pattern: /pg_advisory_xact_lock\s*\(\s*hashtextextended\s*\(\s*\$1\s*,\s*0\s*\)\s*\)/g,
      count: 1
    },
    {
      file: "src/db/migrations/runner.js",
      pattern: /pg_advisory_lock\s*\(\s*\$1::integer\s*,\s*\$2::integer\s*\)/g,
      count: 1
    },
    {
      file: "src/db/migrations/runner.js",
      pattern: /pg_advisory_unlock\s*\(\s*\$1::integer\s*,\s*\$2::integer\s*\)/g,
      count: 1
    }
  ];

  const remaining = new Map(source);
  for (const item of allowed) {
    const text = remaining.get(item.file);
    assert.ok(text !== undefined, "expected lock source exists: " + item.file);
    const matches = text.match(item.pattern) || [];
    assert.equal(matches.length, item.count,
      item.file + " lock expression count must match the reviewed inventory");
    remaining.set(item.file, text.replace(item.pattern, ""));
  }

  for (const [file, text] of remaining) {
    assert.doesNotMatch(text, /\bpg_(?:try_)?advisory_(?:xact_)?(?:lock|unlock)(?:_shared|_all)?\s*\(/i,
      "unreviewed advisory lock API in " + file);
  }
});

test("reviewed advisory lock guard recognizes PostgreSQL try/shared/unlock APIs", () => {
  const pattern = /\bpg_(?:try_)?advisory_(?:xact_)?(?:lock|unlock)(?:_shared|_all)?\s*\(/i;
  for (const sql of [
    "SELECT pg_advisory_lock(1, 2)",
    "SELECT pg_try_advisory_lock(1, 2)",
    "SELECT pg_advisory_lock_shared(1, 2)",
    "SELECT pg_try_advisory_lock_shared(1, 2)",
    "SELECT pg_advisory_unlock(1, 2)",
    "SELECT pg_advisory_unlock_shared(1, 2)",
    "SELECT pg_advisory_unlock_all()",
    "SELECT pg_advisory_xact_lock(1, 2)",
    "SELECT pg_try_advisory_xact_lock(1, 2)"
  ]) {
    assert.match(sql, pattern, sql);
  }
});

test("migration session lock SQL remains parameterized and receives an explicit caller-owned key", () => {
  const source = fs.readFileSync(
    path.join(root, "src/db/migrations/runner.js"),
    "utf8"
  );
  assert.match(source, /function validateLockKey\(lockKey\)/);
  assert.match(source, /validateLockKey\(lockKey\)/);
  assert.match(source, /pg_advisory_lock\(\$1::integer, \$2::integer\)/);
  assert.match(source, /pg_advisory_unlock\(\$1::integer, \$2::integer\)/);
  assert.doesNotMatch(source, /pg_advisory_(?:un)?lock\(\s*\d/);
  assert.doesNotMatch(source, /(?:MIGRATION_LOCK_KEY|DEFAULT_LOCK_KEY)\s*=/);
});


test("proposed migration lock namespace remains unused by reviewed production source", () => {
  const files = listSourceFiles(root);
  for (const file of files) {
    const source = fs.readFileSync(file.absolute, "utf8");
    assert.doesNotMatch(
      source,
      /\bpg_(?:try_)?advisory_(?:xact_)?(?:lock|unlock)(?:_shared)?\s*\(\s*74126\s*,\s*1\b/i,
      "proposed migration lock pair (74126, 1) must not be claimed by " + file.relative
    );
  }
});
