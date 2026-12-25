"use strict";

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const net = require("node:net");
const path = require("node:path");
const { Pool } = require("pg");
const bcrypt = require("bcryptjs");

const databaseUrl = process.env.EXISTING_SCHEMA_DATABASE_URL;
assert.ok(databaseUrl, "EXISTING_SCHEMA_DATABASE_URL is required");
const parsed = new URL(databaseUrl);
assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname),
  "Refusing non-local existing-schema compatibility database");
assert.equal(decodeURIComponent(parsed.pathname.slice(1)),
  "customer_order_existing_schema_test", "Refusing unexpected database");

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

async function waitForHealth(child, base, output) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error("Existing-schema startup exited early: " + output());
    try {
      const response = await fetch(base + "/health", { signal: AbortSignal.timeout(1000) });
      if (response.status === 200 && (await response.json()).ok === true) return;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  throw new Error("Existing-schema startup did not become healthy: " + output());
}

(async () => {
  const pool = new Pool({ connectionString: databaseUrl, max: 2, connectionTimeoutMillis: 5000, query_timeout: 10000 });
  const adminPassword = "CI-Only-Existing-Schema-Admin-123";
  const adminPasswordHash = await bcrypt.hash(adminPassword, 4);
  let child;
  let outputText = "";
  const output = () => outputText;
  try {
    const before = await pool.query(
      "SELECT COUNT(*)::int AS count FROM information_schema.tables WHERE table_schema='public'"
    );
    assert.equal(before.rows[0].count, 0, "Existing-schema fixture database must start empty");

    // Reconstruct only the non-sensitive core-table metadata observed on the
    // staging branch. No staging rows or customer data are copied into CI.
    await pool.query(`
      CREATE TABLE customers (
        id INTEGER PRIMARY KEY,
        username TEXT NOT NULL,
        email TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        created_at TIMESTAMPTZ,
        referral_code TEXT NOT NULL UNIQUE,
        referred_by_customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL,
        CONSTRAINT customers_no_self_referral_check
          CHECK (referred_by_customer_id IS NULL OR referred_by_customer_id <> id)
      );
      CREATE INDEX customers_username_lower_idx ON customers (lower(username));

      CREATE TABLE games (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        active INTEGER DEFAULT 1
      );

      CREATE TABLE packages (
        id INTEGER PRIMARY KEY,
        game_id INTEGER REFERENCES games(id),
        title TEXT NOT NULL,
        price INTEGER NOT NULL,
        active INTEGER DEFAULT 1,
        price_usd NUMERIC(18,6)
      );

      CREATE TABLE orders (
        id INTEGER PRIMARY KEY,
        game_name TEXT NOT NULL,
        package_name TEXT NOT NULL,
        price INTEGER NOT NULL,
        player_id TEXT NOT NULL,
        contact TEXT NOT NULL,
        payment TEXT NOT NULL,
        proof_file TEXT,
        customer_id INTEGER REFERENCES customers(id),
        status TEXT DEFAULT 'Pending',
        created_at TIMESTAMPTZ,
        server_id TEXT
      );
      CREATE SEQUENCE customers_id_seq OWNED BY customers.id;
      CREATE SEQUENCE games_id_seq OWNED BY games.id;
      CREATE SEQUENCE packages_id_seq OWNED BY packages.id;
      CREATE SEQUENCE orders_id_seq OWNED BY orders.id;
    `);

    const port = await freePort();
    child = spawn(process.execPath, ["server.pg.js"], {
      cwd: path.resolve(__dirname, ".."),
      env: {
        ...process.env,
        DATABASE_URL: databaseUrl,
        PORT: String(port),
        NODE_ENV: "test",
        SESSION_SECRET: "ci-only-existing-schema-session-secret",
        ADMIN_PASSWORD_HASH: adminPasswordHash,
        ADMIN_USERNAME: "Amiga"
      },
      stdio: ["ignore", "pipe", "pipe"]
    });
    child.stdout.setEncoding("utf8").on("data", chunk => {
      outputText = (outputText + chunk).slice(-20000);
      process.stdout.write("[existing-schema-app] " + chunk);
    });
    child.stderr.setEncoding("utf8").on("data", chunk => {
      outputText = (outputText + chunk).slice(-20000);
      process.stderr.write("[existing-schema-app] " + chunk);
    });

    const base = "http://127.0.0.1:" + port;
    await waitForHealth(child, base, output);

    const catalog = await fetch(base + "/api/catalog");
    assert.equal(catalog.status, 200);
    assert.deepEqual(await catalog.json(), { games: [], packages: [] });

    const csrfResponse = await fetch(base + "/api/csrf-token");
    assert.equal(csrfResponse.status, 200);
    const { csrfToken } = await csrfResponse.json();
    const cookie = csrfResponse.headers.get("set-cookie")?.split(";")[0];
    assert.ok(csrfToken && cookie, "CSRF token and session cookie must be issued");

    const registration = await fetch(base + "/api/customer/register", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie,
        "x-csrf-token": csrfToken
      },
      body: JSON.stringify({
        username: "legacy_fixture_user",
        email: "legacy-fixture@example.invalid",
        password: "Fixture-Only-Password-123"
      })
    });
    assert.equal(registration.status, 200, "Customer registration must work on the existing-schema shape");
    const registrationBody = await registration.json();
    assert.equal(registrationBody.ok, true);
    const customerCookie = registration.headers.get("set-cookie")?.split(";")[0];
    assert.ok(registrationBody.csrfToken && customerCookie,
      "Customer registration must issue a fresh session and CSRF token");

    const adminLogin = await fetch(base + "/api/admin/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "Amiga", password: adminPassword })
    });
    assert.equal(adminLogin.status, 200, "CI-only admin login must work");
    const adminLoginBody = await adminLogin.json();
    const adminCookie = adminLogin.headers.get("set-cookie")?.split(";")[0];
    assert.ok(adminLoginBody.csrfToken && adminCookie, "Admin session and CSRF token must be issued");

    const gameResponse = await fetch(base + "/api/admin/games", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: adminCookie,
        "x-csrf-token": adminLoginBody.csrfToken
      },
      body: JSON.stringify({ name: "CI Existing Schema Game" })
    });
    assert.equal(gameResponse.status, 200, "Game creation must work with an owned sequence and no id default");
    const gameBody = await gameResponse.json();
    assert.ok(Number.isInteger(gameBody.id) && gameBody.id > 0);

    const packageResponse = await fetch(base + "/api/admin/packages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: adminCookie,
        "x-csrf-token": adminLoginBody.csrfToken
      },
      body: JSON.stringify({ gameId: gameBody.id, title: "CI Existing Schema Package", priceUsd: 1.23 })
    });
    assert.equal(packageResponse.status, 200, "Package creation must work with an owned sequence and no id default");
    const packageBody = await packageResponse.json();
    assert.ok(Number.isInteger(packageBody.id) && packageBody.id > 0);

    const customerRow = await pool.query(
      "SELECT id FROM customers WHERE email=$1",
      ["legacy-fixture@example.invalid"]
    );
    assert.equal(customerRow.rowCount, 1);
    await pool.query(
      "INSERT INTO wallets(customer_id,balance) VALUES($1,50000) ON CONFLICT(customer_id) DO UPDATE SET balance=EXCLUDED.balance",
      [customerRow.rows[0].id]
    );

    const walletOrder = await fetch(base + "/api/orders", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: customerCookie,
        "x-csrf-token": registrationBody.csrfToken
      },
      body: JSON.stringify({
        gameId: gameBody.id,
        packageId: packageBody.id,
        playerId: "ci-existing-schema-player"
      })
    });
    assert.equal(walletOrder.status, 200,
      "Wallet order creation must work with an owned orders sequence and no id default");
    const walletOrderBody = await walletOrder.json();
    assert.ok(walletOrderBody.ok && Number.isInteger(walletOrderBody.orderId));
    const persistedWalletOrder = await pool.query(
      "SELECT id,customer_id,payment,contact FROM orders WHERE id=$1",
      [walletOrderBody.orderId]
    );
    assert.equal(persistedWalletOrder.rowCount, 1);
    assert.equal(persistedWalletOrder.rows[0].customer_id, customerRow.rows[0].id);
    assert.equal(persistedWalletOrder.rows[0].payment, "Wallet");
    assert.equal(persistedWalletOrder.rows[0].contact, "");
    assert.equal(Number(walletOrderBody.balance), Number(50000 - (await pool.query(
      "SELECT price FROM packages WHERE id=$1", [packageBody.id]
    )).rows[0].price));

    const insertedCoreIds = await pool.query(
      "SELECT (SELECT COUNT(*)::int FROM customers) AS customers, " +
      "(SELECT COUNT(*)::int FROM games WHERE name='CI Existing Schema Game') AS games, " +
      "(SELECT COUNT(*)::int FROM packages WHERE title='CI Existing Schema Package') AS packages"
    );
    assert.equal(insertedCoreIds.rows[0].customers, 1);
    assert.equal(insertedCoreIds.rows[0].games, 1);
    assert.equal(insertedCoreIds.rows[0].packages, 1);

    // Preserve guest-order compatibility and the existing non-null legacy
    // payment/contact/player fields without using real payment data.
    await pool.query(
      `INSERT INTO orders
        (id,game_name,package_name,price,player_id,contact,payment,customer_id,status)
       VALUES (nextval(pg_get_serial_sequence('public.orders','id')),'CI Fixture Game','CI Fixture Package',1000,'fixture-player','fixture-contact','KBZPay',NULL,'Pending')`
    );
    const syntheticCounts = await pool.query(
      "SELECT (SELECT COUNT(*)::int FROM customers) AS customers, " +
      "(SELECT COUNT(*)::int FROM orders WHERE customer_id IS NULL) AS guest_orders"
    );
    assert.equal(syntheticCounts.rows[0].customers, 1);
    assert.equal(syntheticCounts.rows[0].guest_orders, 1);

    const sequenceShape = await pool.query(`
      SELECT table_name, column_default,
             pg_get_serial_sequence('public.' || table_name, 'id') AS sequence_name
      FROM information_schema.columns
      WHERE table_schema='public' AND column_name='id'
        AND table_name IN ('customers','games','packages','orders')
      ORDER BY table_name
    `);
    assert.equal(sequenceShape.rowCount, 4);
    for (const row of sequenceShape.rows) {
      assert.equal(row.column_default, null, row.table_name + '.id must mimic staging with no default');
      assert.ok(row.sequence_name, row.table_name + '.id must retain its owned sequence');
    }

    const shape = await pool.query(`
      SELECT table_name,column_name,data_type,is_nullable
      FROM information_schema.columns
      WHERE table_schema='public'
        AND ((table_name='packages' AND column_name IN ('game_id','price','price_usd','active'))
          OR (table_name='games' AND column_name='active')
          OR (table_name='orders' AND column_name IN ('price','player_id','contact','payment','customer_id','status','created_at'))
          OR (table_name='customers' AND column_name IN ('username','referral_code','created_at')))
      ORDER BY table_name,column_name
    `);
    const actual = new Map(shape.rows.map(row => [
      row.table_name + "." + row.column_name,
      row.data_type + ":" + row.is_nullable
    ]));
    assert.equal(actual.get("packages.game_id"), "integer:YES");
    assert.equal(actual.get("packages.price"), "integer:NO");
    assert.equal(actual.get("packages.price_usd"), "numeric:YES");
    assert.equal(actual.get("packages.active"), "integer:YES");
    assert.equal(actual.get("games.active"), "integer:YES");
    assert.equal(actual.get("orders.price"), "integer:NO");
    assert.equal(actual.get("orders.player_id"), "text:NO");
    assert.equal(actual.get("orders.contact"), "text:NO");
    assert.equal(actual.get("orders.payment"), "text:NO");
    assert.equal(actual.get("orders.customer_id"), "integer:YES");
    assert.equal(actual.get("orders.status"), "text:YES");
    assert.equal(actual.get("orders.created_at"), "timestamp with time zone:YES");
    assert.equal(actual.get("customers.username"), "text:NO");
    assert.equal(actual.get("customers.referral_code"), "text:NO");
    assert.equal(actual.get("customers.created_at"), "timestamp with time zone:YES");

    const foreignKeys = await pool.query(
      "SELECT conrelid::regclass::text AS table_name, pg_get_constraintdef(oid,true) AS definition " +
      "FROM pg_constraint WHERE contype='f' AND conrelid IN ('public.packages'::regclass,'public.orders'::regclass)"
    );
    const packageGameFk = foreignKeys.rows.find(row => row.table_name === "packages");
    const orderCustomerFk = foreignKeys.rows.find(row => row.table_name === "orders");
    assert.ok(packageGameFk.definition.includes("REFERENCES games(id)"));
    assert.doesNotMatch(packageGameFk.definition, /ON DELETE CASCADE/i);
    assert.ok(orderCustomerFk.definition.includes("REFERENCES customers(id)"));
    assert.doesNotMatch(orderCustomerFk.definition, /ON DELETE SET NULL/i);

    const usernameIndex = await pool.query(
      "SELECT indexdef FROM pg_indexes WHERE schemaname='public' AND tablename='customers' AND indexname='customers_username_lower_idx'"
    );
    assert.equal(usernameIndex.rowCount, 1);
    assert.match(usernameIndex.rows[0].indexdef, /^CREATE INDEX /,
      "Existing non-unique username index must not be silently rewritten");

    process.stdout.write(
      "EXISTING SCHEMA COMPATIBILITY: PASS (staging-shaped synthetic schema, startup, catalog, registration, guest-order insert; no live rows copied)\\n"
    );
  } catch (error) {
    process.stderr.write(outputText);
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
