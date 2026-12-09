"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const server = fs.readFileSync(path.join(__dirname, "..", "server.pg.js"), "utf8");

test("supplier selection resolves game and package codes from linked catalog records", () => {
  const gameCodeFallback = "COALESCE(NULLIF(BTRIM(gm.supplier_game_code),''),scg.supplier_game_code) AS supplier_game_code";
  const packageCodeFallback = "COALESCE(NULLIF(BTRIM(pm.supplier_package_code),''),scp.supplier_package_code) AS supplier_package_code";
  assert.equal(server.split(gameCodeFallback).length - 1, 2);
  assert.equal(server.split(packageCodeFallback).length - 1, 2);
});

test("supplier mapping fallback remains constrained to the same provider catalog", () => {
  assert.match(server, /scp\\.provider_id=pm\\.provider_id/);
  assert.match(server, /scg\\.provider_id=pm\\.provider_id/);
});

test("blank or whitespace-only mapping codes fall back to catalog codes", () => {
  assert.ok(server.includes("NULLIF(BTRIM(gm.supplier_game_code),'')"));
  assert.ok(server.includes("NULLIF(BTRIM(pm.supplier_package_code),'')"));
});
