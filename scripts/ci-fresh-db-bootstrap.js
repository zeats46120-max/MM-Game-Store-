"use strict";

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const net = require("node:net");
const path = require("node:path");
const { Pool } = require("pg");

const databaseUrl = process.env.FRESH_BOOTSTRAP_DATABASE_URL;
assert.ok(databaseUrl, "FRESH_BOOTSTRAP_DATABASE_URL is required");
const parsed = new URL(databaseUrl);
assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname),
  "Refusing non-local bootstrap database");
assert.equal(decodeURIComponent(parsed.pathname.replace(/^\//, "")),
  "customer_order_bootstrap_test", "Refusing unexpected database");

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

(async () => {
  const pool = new Pool({ connectionString: databaseUrl, max: 2, connectionTimeoutMillis: 5000, query_timeout: 10000 });
  let child;
  let output = "";
  try {
    process.stdout.write("BOOTSTRAP DIAGNOSTIC: checking disposable PostgreSQL connection\\n");
    const before = await pool.query(
      "SELECT COUNT(*)::int AS count FROM information_schema.tables WHERE table_schema='public'"
    );
    assert.equal(before.rows[0].count, 0, "Bootstrap test database must start with zero tables");
    process.stdout.write("BOOTSTRAP DIAGNOSTIC: empty database confirmed\\n");

    const port = await freePort();
    child = spawn(process.execPath, ["server.pg.js"], {
      cwd: path.resolve(__dirname, ".."),
      env: {
        ...process.env,
        DATABASE_URL: databaseUrl,
        PORT: String(port),
        NODE_ENV: "test",
        SESSION_SECRET: "ci-only-fresh-bootstrap-session-secret",
        ADMIN_PASSWORD_HASH: ""
      },
      stdio: ["ignore", "pipe", "pipe"]
    });
    child.stdout.setEncoding("utf8").on("data", chunk => { output = (output + chunk).slice(-20000); process.stdout.write("[bootstrap-app] " + chunk); });
    child.stderr.setEncoding("utf8").on("data", chunk => { output = (output + chunk).slice(-20000); process.stderr.write("[bootstrap-app] " + chunk); });

    process.stdout.write("BOOTSTRAP DIAGNOSTIC: application spawned on port " + port + "; waiting for health\\n");
    const base = "http://127.0.0.1:" + port;
    const deadline = Date.now() + 30000;
    let ready = false;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error("Fresh database startup exited early");
      try {
        const response = await fetch(base + "/health", { signal: AbortSignal.timeout(1000) });
        if (response.status === 200 && (await response.json()).ok === true) {
          ready = true;
          break;
        }
      } catch {}
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    assert.ok(ready, "Application must start successfully against an empty database. Output: " + output);
    process.stdout.write("BOOTSTRAP DIAGNOSTIC: first startup healthy\\n");

    const catalogResponse = await fetch(base + "/api/catalog");
    assert.equal(catalogResponse.status, 200);
    const catalog = await catalogResponse.json();
    assert.deepEqual(catalog, { games: [], packages: [] });

    const required = {
      customers: ["id", "username", "email", "password_hash", "created_at", "referral_code", "referred_by_customer_id"],
      games: ["id", "name", "active"],
      packages: ["id", "game_id", "title", "price", "active", "price_usd"],
      orders: ["id", "game_name", "package_name", "price", "player_id", "server_id", "contact", "payment", "proof_file", "customer_id", "status", "created_at"]
    };
    for (const [table, columns] of Object.entries(required)) {
      const result = await pool.query(
        "SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name=$1",
        [table]
      );
      const actual = new Set(result.rows.map(row => row.column_name));
      for (const column of columns) assert.ok(actual.has(column), table + "." + column + " must exist");
    }
    process.stdout.write("BOOTSTRAP DIAGNOSTIC: required core schema verified\\n");
    const schemaAfterFirstStartup = await pool.query(
      "SELECT COUNT(*)::int AS count FROM information_schema.tables WHERE table_schema='public'"
    );

    // Restart against the same populated disposable database to verify repeatable startup DDL.
    child.kill("SIGTERM");
    await Promise.race([
      new Promise(resolve => child.once("exit", resolve)),
      new Promise(resolve => setTimeout(resolve, 3000))
    ]);
    if (child.exitCode === null) child.kill("SIGKILL");
    child = null;

    child = spawn(process.execPath, ["server.pg.js"], {
      cwd: path.resolve(__dirname, ".."),
      env: {
        ...process.env,
        DATABASE_URL: databaseUrl,
        PORT: String(port),
        NODE_ENV: "test",
        SESSION_SECRET: "ci-only-fresh-bootstrap-session-secret",
        ADMIN_PASSWORD_HASH: ""
      },
      stdio: ["ignore", "pipe", "pipe"]
    });
    child.stdout.setEncoding("utf8").on("data", chunk => output += chunk);
    child.stderr.setEncoding("utf8").on("data", chunk => output += chunk);
    process.stdout.write("BOOTSTRAP DIAGNOSTIC: restarted app; waiting for repeatable startup\\n");
    let restarted = false;
    const restartDeadline = Date.now() + 30000;
    while (Date.now() < restartDeadline) {
      if (child.exitCode !== null) throw new Error("Second startup exited early");
      try {
        const response = await fetch(base + "/health", { signal: AbortSignal.timeout(1000) });
        if (response.status === 200 && (await response.json()).ok === true) {
          restarted = true;
          break;
        }
      } catch {}
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    assert.ok(restarted, "Application must restart against its existing schema. Output: " + output);
    process.stdout.write("BOOTSTRAP DIAGNOSTIC: second startup healthy\\n");
    const afterRestart = await pool.query(
      "SELECT COUNT(*)::int AS count FROM information_schema.tables WHERE table_schema='public'"
    );
    assert.equal(afterRestart.rows[0].count, schemaAfterFirstStartup.rows[0].count,
      "Second startup must not add or remove public tables");
    const seeded = await pool.query(
      "SELECT (SELECT COUNT(*)::int FROM supplier_providers) AS providers, " +
      "(SELECT COUNT(*)::int FROM wallet_payment_settings) AS payment_methods"
    );
    assert.equal(seeded.rows[0].providers, 3, "Supplier provider seed rows must not duplicate");
    assert.equal(seeded.rows[0].payment_methods, 2, "Wallet payment settings must not duplicate");
    const catalogAfterRestart = await fetch(base + "/api/catalog");
    assert.equal(catalogAfterRestart.status, 200);
    assert.deepEqual(await catalogAfterRestart.json(), { games: [], packages: [] });
    process.stdout.write("FRESH DATABASE BOOTSTRAP: PASS (empty database -> app ready, core schema + catalog API)\n");
  } catch (error) {
    process.stderr.write(output);
    throw error;
  } finally {
    if (child && child.exitCode === null) {
      child.kill("SIGTERM");
      await Promise.race([
        new Promise(resolve => child.once("exit", resolve)),
        new Promise(resolve => setTimeout(resolve, 3000))
      ]);
      if (child.exitCode === null) child.kill("SIGKILL");
    }
    await pool.end();
  }
})().catch(error => {
  process.stderr.write((error && error.stack) || String(error));
  process.exitCode = 1;
});
