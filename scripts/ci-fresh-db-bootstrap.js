"use strict";

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const net = require("node:net");
const path = require("node:path");
const { Pool } = require("pg");
const http = require("node:http");

const databaseUrl = process.env.FRESH_BOOTSTRAP_DATABASE_URL;
assert.ok(databaseUrl, "FRESH_BOOTSTRAP_DATABASE_URL is required");
const parsed = new URL(databaseUrl);
assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname),
  "Refusing non-local bootstrap database");
assert.equal(decodeURIComponent(parsed.pathname.replace(/^\//, "")),
  "customer_order_bootstrap_test", "Refusing unexpected database");

function healthOk(base, timeoutMs = 1000) {
  return new Promise(resolve => {
    let settled = false;
    let timer;
    const finish = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const request = http.get(base + "/health", response => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", chunk => {
        body += chunk;
        if (body.length > 1024) {
          request.destroy();
          finish(false);
        }
      });
      response.on("end", () => {
        try {
          finish(response.statusCode === 200 && JSON.parse(body).ok === true);
        } catch {
          finish(false);
        }
      });
      response.on("error", () => finish(false));
    });
    request.on("error", () => finish(false));
    timer = setTimeout(() => {
      request.destroy();
      finish(false);
    }, timeoutMs);
  });
}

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
      if (await healthOk(base)) {
        ready = true;
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    assert.ok(ready, "Application must start successfully against an empty database. Output: " + output);
    process.stdout.write("BOOTSTRAP DIAGNOSTIC: first startup healthy\\n");

    const catalogResponse = await fetch(base + "/api/catalog");
    assert.equal(catalogResponse.status, 200);
    const catalog = await catalogResponse.json();
    assert.deepEqual(catalog, { games: [], packages: [] });

    // Create a synthetic authenticated customer session before restart.
    // The same signed cookie must remain valid after the app process is replaced.
    const csrfResponse = await fetch(base + "/api/csrf-token");
    assert.equal(csrfResponse.status, 200);
    const csrfCookie = csrfResponse.headers.get("set-cookie");
    assert.ok(csrfCookie, "CSRF bootstrap must issue a session cookie");
    const csrfCookiePair = csrfCookie.split(";")[0];
    const csrfBody = await csrfResponse.json();
    assert.ok(csrfBody.csrfToken);
    const sessionUsername = "session_restart_" + process.pid;
    const sessionEmail = "session-restart-" + process.pid + "@example.test";
    const registerResponse = await fetch(base + "/api/customer/register", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: csrfCookiePair,
        "x-csrf-token": csrfBody.csrfToken
      },
      body: JSON.stringify({
        username: sessionUsername,
        email: sessionEmail,
        password: "CI-only-session-password-2026"
      })
    });
    assert.equal(registerResponse.status, 200, "Synthetic customer registration must create a session");
    const registerBody = await registerResponse.json();
    assert.ok(registerBody.csrfToken, "Registration must return the rotated session CSRF token");
    const authenticatedSetCookie = registerResponse.headers.get("set-cookie");
    assert.ok(authenticatedSetCookie, "Registration must issue the authenticated session cookie");
    const authenticatedCookie = authenticatedSetCookie.split(";")[0];
    const beforeRestartMe = await fetch(base + "/api/customer/me", {
      headers: { cookie: authenticatedCookie }
    });
    assert.equal(beforeRestartMe.status, 200);
    const beforeRestartMeBody = await beforeRestartMe.json();
    assert.equal(beforeRestartMeBody.loggedIn, true);
    assert.equal(beforeRestartMeBody.customer.username, sessionUsername);
    process.stdout.write("SESSION PERSISTENCE: synthetic customer session created and authenticated before restart\\n");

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
    const walletSafetySchema = await pool.query(`
      SELECT
        EXISTS (
          SELECT 1 FROM information_schema.tables
          WHERE table_schema='public' AND table_name='wallet_order_idempotency'
        ) AS order_idempotency_table,
        EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema='public' AND table_name='wallet_deposits' AND column_name='proof_sha256'
        ) AS deposit_proof_hash_column,
        EXISTS (
          SELECT 1 FROM pg_indexes
          WHERE schemaname='public' AND indexname='wallet_deposits_proof_sha256_uidx'
        ) AS deposit_proof_hash_unique_index
    `);
    assert.deepEqual(walletSafetySchema.rows[0], {
      order_idempotency_table: true,
      deposit_proof_hash_column: true,
      deposit_proof_hash_unique_index: true
    }, "Wallet order and deposit proof safety migrations must be installed on a fresh database");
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
      if (await healthOk(base)) {
        restarted = true;
        break;
      }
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
    const afterRestartMe = await fetch(base + "/api/customer/me", {
      headers: { cookie: authenticatedCookie }
    });
    assert.equal(afterRestartMe.status, 200);
    const afterRestartMeBody = await afterRestartMe.json();
    assert.equal(afterRestartMeBody.loggedIn, true,
      "Authenticated session must survive application restart");
    assert.equal(afterRestartMeBody.customer.username, sessionUsername,
      "The same customer identity must remain authenticated after restart");
    process.stdout.write("SESSION PERSISTENCE: PASS (same customer session remains valid after app restart)\\n");
    const catalogAfterRestart = await fetch(base + "/api/catalog");
    assert.equal(catalogAfterRestart.status, 200);
    assert.deepEqual(await catalogAfterRestart.json(), { games: [], packages: [] });
    // Verify the standalone baseline SQL remains identical to the live app's
    // four core table contract without seeding an owner-managed catalog.
    const baselineSchema = "base_schema_" + crypto.randomBytes(6).toString("hex");
    await pool.query('CREATE SCHEMA "' + baselineSchema + '"');
    const baselinePool = new Pool({
      connectionString: databaseUrl,
      max: 2,
      connectionTimeoutMillis: 5000,
      query_timeout: 10000,
      options: "-c search_path=" + baselineSchema
    });
    try {
      const baselineSql = await fs.readFile(
        path.join(__dirname, "..", "migrations", "0001_base_schema.sql"),
        "utf8"
      );
      await baselinePool.query(baselineSql);
      const columnsSql = `
        SELECT table_name,column_name,data_type,is_nullable,numeric_precision,numeric_scale
        FROM information_schema.columns
        WHERE table_schema=$1
          AND table_name IN ('customers','games','packages','orders')
          AND column_name NOT IN ('price_usd','proof_retention_at')
        ORDER BY table_name,column_name
      `;
      const runtimeColumns = await pool.query(columnsSql, ["public"]);
      const baselineColumns = await baselinePool.query(columnsSql, [baselineSchema]);
      assert.deepEqual(baselineColumns.rows, runtimeColumns.rows,
        "0001 baseline migration must match the runtime core table types and nullability");
      const seededCatalog = await baselinePool.query(
        "SELECT (SELECT COUNT(*)::int FROM games) AS games,(SELECT COUNT(*)::int FROM packages) AS packages"
      );
      assert.deepEqual(seededCatalog.rows[0], { games: 0, packages: 0 },
        "baseline migration must not seed an owner-managed catalog");
      process.stdout.write("BASE SCHEMA MIGRATION CONTRACT: PASS (runtime types/nullability match; no catalog seed rows)\n");
    } finally {
      await baselinePool.end();
      await pool.query('DROP SCHEMA IF EXISTS "' + baselineSchema + '" CASCADE');
    }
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
