"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const server = fs.readFileSync(path.join(__dirname, "..", "server.pg.js"), "utf8");

test("Render readiness endpoint checks PostgreSQL and does not expose internal errors", () => {
  const routeStart = server.indexOf('app.get("/health"');
  const routeEnd = server.indexOf("\n});", routeStart);
  assert.ok(routeStart >= 0);
  const route = server.slice(routeStart, routeEnd + 4);
  assert.match(route, /await pool\.query\("SELECT 1 AS ok"\)/);
  assert.match(route, /s\.status\(200\)\.json\(\{ok:true\}\)/);
  assert.match(route, /s\.status\(503\)\.json\(\{ok:false\}\)/);
  assert.match(route, /Cache-Control/);
  assert.doesNotMatch(route, /error\.message|stack/);
});

test("Render readiness endpoint is registered before sessions and CSRF middleware", () => {
  const route = server.indexOf('app.get("/health"');
  const session = server.indexOf("app.use(createSessionMiddleware");
  const csrf = server.indexOf('app.use("/api",csrfProtection)');
  assert.ok(route >= 0 && route < session && route < csrf);
});
