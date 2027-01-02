const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const net = require("node:net");
const path = require("node:path");
const test = require("node:test");
const { Pool } = require("pg");

const projectRoot = path.resolve(__dirname, "..");

async function freePort() {
  const listener = net.createServer();
  await new Promise((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", resolve);
  });
  const { port } = listener.address();
  await new Promise((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
  return port;
}

function cookieFrom(response, fallback = "") {
  const headers = typeof response.headers.getSetCookie === "function"
    ? response.headers.getSetCookie()
    : [response.headers.get("set-cookie")].filter(Boolean);
  const cookies = headers.map((value) => value.split(";")[0]).filter(Boolean);
  return cookies.length ? cookies.join("; ") : fallback;
}

async function waitForServer(child, url, readOutput) {
  const deadline = Date.now() + 15000;
  let lastError;

  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Application exited before becoming ready:\n${readOutput()}`);
    }
    try {
      const response = await fetch(url);
      if (response.ok) return response;
      lastError = new Error(`Readiness request returned ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }

  throw new Error(`Application did not become ready: ${lastError}\n${readOutput()}`);
}

test("customer order history is private and omits payment and proof storage fields", {
  skip: !process.env.TEST_DATABASE_URL && "TEST_DATABASE_URL is required for PostgreSQL integration coverage",
  timeout: 45000
}, async () => {
  const databaseUrl = process.env.TEST_DATABASE_URL;
  assert.ok(databaseUrl, "Set TEST_DATABASE_URL to the disposable customer_order_privacy_test database");

  const parsedDatabaseUrl = new URL(databaseUrl);
  assert.ok(
    ["localhost", "127.0.0.1", "[::1]"].includes(parsedDatabaseUrl.hostname),
    "Refusing to run against a non-local PostgreSQL server",
  );
  const databaseName = decodeURIComponent(parsedDatabaseUrl.pathname.replace(/^\//, ""));
  assert.equal(
    databaseName,
    "customer_order_privacy_test",
    "Refusing to run against anything except the disposable customer_order_privacy_test database",
  );

  const pool = new Pool({ connectionString: databaseUrl, max: 3 });
  let child;
  let childOutput = "";

  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS customers (
        id SERIAL PRIMARY KEY,
        username TEXT NOT NULL UNIQUE,
        email TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        referral_code TEXT UNIQUE,
        referred_by_customer_id INTEGER REFERENCES customers(id)
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS games (
        id SERIAL PRIMARY KEY
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS packages (
        id SERIAL PRIMARY KEY,
        price NUMERIC(14,2) NOT NULL DEFAULT 0
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS orders (
        id SERIAL PRIMARY KEY,
        customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
        game_name TEXT NOT NULL,
        package_name TEXT NOT NULL,
        price NUMERIC(14,2) NOT NULL,
        player_id TEXT,
        server_id TEXT,
        payment TEXT,
        proof_file TEXT,
        status TEXT NOT NULL DEFAULT 'Pending',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    // Match the legacy orders schema used by the application in this disposable test database.
    await pool.query("ALTER TABLE orders ADD COLUMN IF NOT EXISTS contact TEXT NOT NULL DEFAULT ''");

    const port = await freePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    child = spawn(process.execPath, ["server.pg.js"], {
      cwd: projectRoot,
      env: {
        ...process.env,
        DATABASE_URL: databaseUrl,
        NODE_ENV: "test",
        PORT: String(port),
        SESSION_SECRET: "customer-order-privacy-test-session-secret",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.setEncoding("utf8").on("data", (data) => { childOutput += data; });
    child.stderr.setEncoding("utf8").on("data", (data) => { childOutput += data; });

    const csrfResponse = await waitForServer(
      child,
      `${baseUrl}/api/csrf-token`,
      () => childOutput,
    );
    const reportOnlyPolicy = csrfResponse.headers.get("content-security-policy-report-only") || "";
    assert.ok(reportOnlyPolicy, "CSP report-only header should be present");
    assert.match(reportOnlyPolicy, /default-src 'self'/);
    assert.match(reportOnlyPolicy, /script-src-attr 'none'/);
    assert.match(reportOnlyPolicy, /style-src-attr 'none'/);
    assert.match(reportOnlyPolicy, /https:\/\/play-lh\.googleusercontent\.com/);
    assert.equal(csrfResponse.headers.get("content-security-policy"), null, "CSP must remain report-only, not enforced");

    const healthResponse = await fetch(`${baseUrl}/health`);
    assert.equal(healthResponse.status, 200);
    assert.deepEqual(await healthResponse.json(), { ok: true });
    let cookie = cookieFrom(csrfResponse);
    const csrf = (await csrfResponse.json()).csrfToken;
    assert.ok(cookie, "CSRF bootstrap should establish a session cookie");
    assert.ok(csrf, "CSRF bootstrap should return a token");

    const unauthenticated = await fetch(`${baseUrl}/api/customer/orders`);
    assert.equal(unauthenticated.status, 401);

    const unique = crypto.randomBytes(6).toString("hex");
    const registrationResponse = await fetch(`${baseUrl}/api/customer/register`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie,
        "x-csrf-token": csrf,
      },
      body: JSON.stringify({
        username: `privacy_${unique}`,
        email: `privacy-${unique}@example.test`,
        password: "test-only-password-123",
      }),
    });
    assert.equal(registrationResponse.status, 200, await registrationResponse.text());
    cookie = cookieFrom(registrationResponse, cookie);

    const customer = await pool.query(
      "SELECT id FROM customers WHERE email=$1",
      [`privacy-${unique}@example.test`],
    );
    assert.equal(customer.rowCount, 1);

    const sentinels = {
      payment: `PAYMENT_PRIVATE_SENTINEL_${unique}`,
      proof: `PROOF_PRIVATE_SENTINEL_${unique}`,
    };
    const inserted = await pool.query(
      `INSERT INTO orders
        (customer_id,game_name,package_name,price,player_id,server_id,payment,proof_file,status)
       VALUES($1,'Test Game','Test Package',12.50,'player-123','server-4',$2,$3,'Pending')
       RETURNING id`,
      [customer.rows[0].id, sentinels.payment, sentinels.proof],
    );

    const secondCsrfResponse = await fetch(`${baseUrl}/api/csrf-token`);
    let secondCookie = cookieFrom(secondCsrfResponse);
    const secondCsrf = (await secondCsrfResponse.json()).csrfToken;
    assert.ok(secondCookie, "Second customer should receive a separate session cookie");
    assert.ok(secondCsrf, "Second customer should receive a CSRF token");

    const secondRegistrationResponse = await fetch(`${baseUrl}/api/customer/register`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: secondCookie,
        "x-csrf-token": secondCsrf,
      },
      body: JSON.stringify({
        username: `privacy_other_${unique}`,
        email: `privacy-other-${unique}@example.test`,
        password: "test-only-password-123",
      }),
    });
    assert.equal(secondRegistrationResponse.status, 200, await secondRegistrationResponse.text());
    secondCookie = cookieFrom(secondRegistrationResponse, secondCookie);

    const secondCustomer = await pool.query(
      "SELECT id FROM customers WHERE email=$1",
      [`privacy-other-${unique}@example.test`],
    );
    assert.equal(secondCustomer.rowCount, 1);
    assert.notEqual(secondCustomer.rows[0].id, customer.rows[0].id);

    // Concurrent case-insensitive username registrations must serialize and reject one request.
    const raceSessions = await Promise.all([0, 1].map(async () => {
      const response = await fetch(`${baseUrl}/api/csrf-token`);
      return { cookie: cookieFrom(response), csrf: (await response.json()).csrfToken };
    }));
    const raceResults = await Promise.all(raceSessions.map((session, index) =>
      fetch(`${baseUrl}/api/customer/register`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie: session.cookie, "x-csrf-token": session.csrf },
        body: JSON.stringify({
          username: index === 0 ? `RaceUser_${unique}` : `raceuser_${unique}`,
          email: `race-${index}-${unique}@example.test`,
          password: "test-only-password-123",
        }),
      })
    ));
    assert.deepEqual(raceResults.map((response) => response.status).sort((a, b) => a - b), [200, 409]);
    const raceCustomers = await pool.query("SELECT id FROM customers WHERE LOWER(username)=LOWER($1)", [`RaceUser_${unique}`]);
    assert.equal(raceCustomers.rowCount, 1, "concurrent registration must create exactly one customer");
    const secondOrder = await pool.query(
      `INSERT INTO orders
        (customer_id,game_name,package_name,price,player_id,server_id,payment,proof_file,status)
       VALUES($1,'Other Game','Other Package',24.00,'other-player','other-server',
         'OTHER_PAYMENT_SENTINEL','OTHER_PROOF_SENTINEL','Pending')
       RETURNING id`,
      [secondCustomer.rows[0].id],
    );

    const ordersResponse = await fetch(`${baseUrl}/api/customer/orders`, {
      headers: { cookie },
    });
    assert.equal(ordersResponse.status, 200);
    const orders = await ordersResponse.json();
    assert.equal(orders.length, 1);
    assert.equal(orders[0].id, inserted.rows[0].id);
    assert.notEqual(orders[0].id, secondOrder.rows[0].id);
    assert.deepEqual(
      Object.keys(orders[0]).sort(),
      ["created_at", "game_name", "id", "package_name", "player_id", "price", "server_id", "status"].sort(),
    );
    assert.doesNotMatch(JSON.stringify(orders), /payment|proof_file/i);
    assert.doesNotMatch(JSON.stringify(orders), new RegExp(sentinels.payment));
    assert.doesNotMatch(JSON.stringify(orders), new RegExp(sentinels.proof));
  } finally {
    if (child && child.exitCode === null) {
      child.kill("SIGTERM");
      await Promise.race([
        new Promise((resolve) => child.once("exit", resolve)),
        new Promise((resolve) => setTimeout(resolve, 3000)),
      ]);
      if (child.exitCode === null) child.kill("SIGKILL");
    }
    await pool.end();
  }
});
