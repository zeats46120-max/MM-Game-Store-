"use strict";

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const { Pool } = require("pg");

const port = 3122;
const base = "http://127.0.0.1:" + port;
const adminUsername = "Amiga";
const adminPassword = "ci-only-supplier-admin-password";
const runId = crypto.randomBytes(6).toString("hex");
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
let child;
let output = "";
let providerId = null;
let gameId = null;
let packageId = null;

function cookieFrom(response, fallback = "") {
  const all = typeof response.headers.getSetCookie === "function"
    ? response.headers.getSetCookie()
    : [response.headers.get("set-cookie") || ""];
  const item = all.find(value => value.startsWith("connect.sid="));
  return item ? item.split(";")[0] : fallback;
}

async function request(path, { method = "GET", cookie, csrf, body } = {}) {
  const headers = {};
  if (cookie) headers.cookie = cookie;
  if (csrf) headers["x-csrf-token"] = csrf;
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(base + path, {
    method, headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10000)
  });
  const raw = await response.text();
  let data;
  try { data = raw ? JSON.parse(raw) : null; } catch { data = raw; }
  return { status: response.status, data, response };
}

async function main() {
  assert.ok(process.env.DATABASE_URL, "Disposable DATABASE_URL is required");
  const parsed = new URL(process.env.DATABASE_URL);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname),
    "Refusing non-local supplier test database");
  assert.equal(decodeURIComponent(parsed.pathname.replace(/^\//, "")),
    "customer_order_privacy_test", "Refusing unexpected database");

  child = spawn(process.execPath, ["server.pg.js"], {
    env: {
      ...process.env,
      PORT: String(port),
      NODE_ENV: "test",
      SESSION_SECRET: "ci-only-supplier-session-secret",
      ADMIN_USERNAME: adminUsername,
      ADMIN_PASSWORD_HASH: require("bcryptjs").hashSync(adminPassword, 4),
      PROOF_STORAGE_DRIVER: "local"
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  child.stdout.on("data", chunk => output = (output + chunk.toString()).slice(-16000));
  child.stderr.on("data", chunk => output = (output + chunk.toString()).slice(-16000));

  const deadline = Date.now() + 60000;
  while (Date.now() < deadline && !output.includes("MM GAME STORE PostgreSQL server ready")) {
    if (child.exitCode !== null) throw new Error("Application exited early: " + child.exitCode + "\n" + output);
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  assert.ok(output.includes("MM GAME STORE PostgreSQL server ready"),
    "Supplier test application should finish startup");

  const game = await pool.query(
    "INSERT INTO games(name,active) VALUES($1,1) RETURNING id",
    ["CI Supplier Game " + runId]
  );
  gameId = game.rows[0].id;
  const pkg = await pool.query(
    "INSERT INTO packages(game_id,title,price,price_usd,active) VALUES($1,$2,620,0.100000,1) RETURNING id",
    [gameId, "CI Supplier Package " + runId]
  );
  packageId = pkg.rows[0].id;
  const provider = await pool.query(
    "INSERT INTO supplier_providers(code,name,base_url,enabled) VALUES($1,$2,NULL,FALSE) RETURNING id",
    ["CI-" + runId, "CI Supplier " + runId]
  );
  providerId = provider.rows[0].id;

  const bootstrap = await request("/api/csrf-token");
  assert.equal(bootstrap.status, 200);
  let cookie = cookieFrom(bootstrap.response);
  let csrf = bootstrap.data.csrfToken;
  assert.ok(cookie && csrf, "CSRF bootstrap must create a session");
  const unauthenticated = await request("/api/admin/suppliers", {});
  assert.equal(unauthenticated.status, 401, "Supplier registry must require admin authentication");
  const missingCsrf = await request("/api/admin/suppliers/" + providerId + "/catalog/games", {
    method: "POST", cookie, body: { name: "blocked" }
  });
  assert.equal(missingCsrf.status, 403, "Supplier mutations must require CSRF");

  const login = await request("/api/admin/login", {
    method: "POST", cookie, csrf,
    body: { username: adminUsername, password: adminPassword }
  });
  assert.equal(login.status, 200, "Synthetic CI admin login must succeed");
  cookie = cookieFrom(login.response, cookie);
  const refreshed = await request("/api/csrf-token", { cookie });
  assert.equal(refreshed.status, 200);
  cookie = cookieFrom(refreshed.response, cookie);
  csrf = refreshed.data.csrfToken;
  assert.ok(csrf, "Authenticated session must have a CSRF token");

  async function api(path, method = "GET", body) {
    const result = await request(path, { method, cookie, csrf, body });
    if (result.status < 200 || result.status >= 300) {
      throw new Error(method + " " + path + " returned " + result.status + ": " + JSON.stringify(result.data));
    }
    return result.data;
  }
  function pass(label) { process.stdout.write("SUPPLIER AUDIT PASS: " + label + "\n"); }

  const root = "/api/admin/suppliers/" + providerId;
  const registry = await api("/api/admin/suppliers");
  assert.ok(registry.suppliers.some(item => Number(item.id) === Number(providerId)));
  pass("admin supplier registry and authentication/CSRF boundaries");

  const createdGame = await api(root + "/catalog/games", "POST", {
    name: "Supplier Game " + runId, supplier_game_code: "SG-" + runId, active: true
  });
  const supplierGameId = createdGame.game.id;
  assert.equal(createdGame.game.active, true);
  const updatedGame = await api(root + "/catalog/games/" + supplierGameId, "PUT", {
    name: "Supplier Game Updated " + runId, supplier_game_code: "SG-" + runId,
    active: true
  });
  assert.equal(updatedGame.game.name, "Supplier Game Updated " + runId);
  pass("supplier catalog game create and update");

  const invalidCost = await request(root + "/catalog/packages", {
    method: "POST", cookie, csrf,
    body: { supplier_game_id: supplierGameId, name: "Invalid Cost", cost: -1, currency: "USD" }
  });
  assert.equal(invalidCost.status, 400, "Negative supplier costs must be rejected");

  const createdPackage = await api(root + "/catalog/packages", "POST", {
    supplier_game_id: supplierGameId, name: "Supplier Package " + runId,
    supplier_package_code: "SP-" + runId, cost: 0.1, currency: "USD", active: true
  });
  const supplierPackageId = createdPackage.package.id;
  assert.equal(Number(createdPackage.package.cost), 0.1);
  pass("supplier catalog package create and invalid-cost validation");

  await api(root + "/game-mappings", "POST", {
    game_id: gameId, supplier_catalog_game_id: supplierGameId, active: true
  });
  await api(root + "/package-mappings", "POST", {
    package_id: packageId, supplier_catalog_package_id: supplierPackageId, active: true
  });
  await api(root + "/status", "PUT", { enabled: true });

  let detail = await api(root);
  assert.equal(detail.supplier.enabled, true);
  assert.ok(detail.gameMappings.some(item => Number(item.supplier_catalog_game_id) === Number(supplierGameId)));
  assert.ok(detail.packageMappings.some(item => Number(item.supplier_catalog_package_id) === Number(supplierPackageId)));
  pass("game/package mapping create, supplier enable and detail read");

  await api(root + "/game-mappings", "POST", {
    game_id: gameId, supplier_catalog_game_id: supplierGameId, active: false
  });
  await api(root + "/game-mappings", "POST", {
    game_id: gameId, supplier_catalog_game_id: supplierGameId, active: true
  });
  await api(root + "/package-mappings", "POST", {
    package_id: packageId, supplier_catalog_package_id: supplierPackageId, active: false
  });
  await api(root + "/package-mappings", "POST", {
    package_id: packageId, supplier_catalog_package_id: supplierPackageId, active: true
  });
  pass("game/package mapping update and re-enable");

  const catalog = await api(root + "/catalog");
  assert.ok(catalog.games.some(item => Number(item.id) === Number(supplierGameId)));
  assert.ok(catalog.packages.some(item => Number(item.id) === Number(supplierPackageId)));

  const before = await pool.query("SELECT price_usd::text,price::text FROM packages WHERE id=$1", [packageId]);
  assert.equal(Number(before.rows[0].price_usd), 0.1);
  const updatedPackage = await api(root + "/catalog/packages/" + supplierPackageId, "PUT", {
    supplier_game_id: supplierGameId, name: "Supplier Package Updated " + runId,
    supplier_package_code: "SP-" + runId, cost: 0.2, currency: "USD", active: true
  });
  assert.equal(Number(updatedPackage.package.cost), 0.2);
  assert.equal(updatedPackage.price_changed, true);

  const after = await pool.query("SELECT price_usd::text,price::text FROM packages WHERE id=$1", [packageId]);
  assert.equal(Number(after.rows[0].price_usd), 0.2,
    "Eligible supplier cost increase must update the synthetic store package USD price");
  assert.equal(Number(after.rows[0].price), 1240,
    "Store price must use 6000 MMK/USD, 3.5% margin and 10-MMK rounding");
  const supplierHistory = await api(root + "/price-history");
  assert.ok(supplierHistory.history.some(item =>
    Number(item.supplier_catalog_package_id) === Number(supplierPackageId) &&
    Number(item.old_cost) === 0.1 && Number(item.new_cost) === 0.2
  ));
  const storeHistory = await api("/api/admin/store-package-price-history");
  assert.ok(storeHistory.history.some(item =>
    Number(item.package_id) === Number(packageId) &&
    item.change_source === "supplier_auto"
  ));
  pass("supplier cost update, automatic store repricing and both price-history APIs");

  const disabled = await api(root + "/status", "PUT", { enabled: false });
  assert.equal(disabled.ok, true);
  const disabledRow = await pool.query("SELECT enabled FROM supplier_providers WHERE id=$1", [providerId]);
  assert.equal(disabledRow.rows[0].enabled, false);
  pass("supplier disable status transition");

  const deletedPackageMapping = await api(root + "/package-mappings/" +
    detail.packageMappings.find(item => Number(item.supplier_catalog_package_id) === Number(supplierPackageId)).id, "DELETE");
  assert.equal(deletedPackageMapping.ok, true);
  const deletedGameMapping = await api(root + "/game-mappings/" +
    detail.gameMappings.find(item => Number(item.supplier_catalog_game_id) === Number(supplierGameId)).id, "DELETE");
  assert.equal(deletedGameMapping.ok, true);
  const deletedCatalogPackage = await api(root + "/catalog/packages/" + supplierPackageId, "DELETE");
  assert.equal(deletedCatalogPackage.deleted, true);
  const deletedCatalogGame = await api(root + "/catalog/games/" + supplierGameId, "DELETE");
  assert.equal(deletedCatalogGame.deleted, true);
  detail = await api(root);
  assert.equal(detail.gameMappings.length, 0);
  assert.equal(detail.packageMappings.length, 0);
  pass("mapping delete and supplier catalog package/game delete");

  const missing = await request("/api/admin/suppliers/999999999/price-history", { cookie });
  assert.equal(missing.status, 404, "Unknown supplier history must return 404");
}

main().catch(error => {
  process.stderr.write(output);
  process.stderr.write((error && error.stack) || String(error));
  process.exitCode = 1;
}).finally(async () => {
  if (child && child.exitCode === null) {
    child.kill("SIGTERM");
    await Promise.race([
      new Promise(resolve => child.once("exit", resolve)),
      new Promise(resolve => setTimeout(resolve, 3000))
    ]);
    if (child.exitCode === null) child.kill("SIGKILL");
  }
  try {
    if (providerId !== null) await pool.query("DELETE FROM supplier_providers WHERE id=$1", [providerId]);
    if (packageId !== null) {
      await pool.query("DELETE FROM store_package_price_history WHERE package_id=$1", [packageId]);
      await pool.query("DELETE FROM packages WHERE id=$1", [packageId]);
    }
    if (gameId !== null) await pool.query("DELETE FROM games WHERE id=$1", [gameId]);
  } catch (error) {
    process.stderr.write("Supplier fixture cleanup failed: " + error.message + "\n");
    process.exitCode = 1;
  }
  await pool.end().catch(() => {});
});
