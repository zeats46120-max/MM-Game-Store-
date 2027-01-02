"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

test("Admin router maps every MMGS page and does not reference removed Owner Control", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "public/js/admin-page.js"), "utf8");
  const start = source.indexOf("function showAdminPage(");
  const end = source.indexOf("\nlet adminGames", start);
  assert.ok(start >= 0 && end > start, "showAdminPage router must exist");
  const router = source.slice(start, end);
  const indexLine = "const index={dashboard:0,games:1,suppliers:2,'supplier-cost-changes':3,wallet:4,customers:5,orders:6,reports:7}[name];";
  assert.ok(router.includes(indexLine), "all supported Admin pages must have a navigation index");
  assert.ok(router.indexOf(indexLine) < router.indexOf("if(nav[index])"), "navigation index must be defined before use");
  assert.ok(!router.includes("owner-control"), "removed Owner Control route must not remain");
});
