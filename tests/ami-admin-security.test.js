"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createAmiAdminGuard } = require("../ami-admin-security");

function invoke(guard, session) {
  const result = { status: null, body: null, nextCalled: false };
  const req = { session };
  const res = {
    status(code) {
      result.status = code;
      return this;
    },
    json(body) {
      result.body = body;
      return this;
    }
  };
  guard(req, res, () => {
    result.nextCalled = true;
  });
  return result;
}

test("AMI Admin guard is disabled by default", () => {
  const result = invoke(createAmiAdminGuard(), {
    admin: true,
    adminUsername: "Amiga"
  });
  assert.equal(result.status, 404);
  assert.equal(result.nextCalled, false);
});

test("disabled guard remains unavailable even for allowlisted admin", () => {
  const guard = createAmiAdminGuard({
    enabled: false,
    allowedUsernames: ["Amiga"]
  });
  const result = invoke(guard, { admin: true, adminUsername: "Amiga" });
  assert.equal(result.status, 404);
  assert.equal(result.nextCalled, false);
});

test("enabled guard requires an authenticated admin session", () => {
  const guard = createAmiAdminGuard({
    enabled: true,
    allowedUsernames: ["Amiga"]
  });
  for (const session of [undefined, {}, { admin: false, adminUsername: "Amiga" }]) {
    const result = invoke(guard, session);
    assert.equal(result.status, 401);
    assert.equal(result.nextCalled, false);
  }
});

test("enabled guard rejects an authenticated admin outside the allowlist", () => {
  const guard = createAmiAdminGuard({
    enabled: true,
    allowedUsernames: ["Amiga"]
  });
  const result = invoke(guard, { admin: true, adminUsername: "OtherAdmin" });
  assert.equal(result.status, 403);
  assert.equal(result.nextCalled, false);
});

test("enabled guard rejects missing or non-string usernames", () => {
  const guard = createAmiAdminGuard({
    enabled: true,
    allowedUsernames: ["Amiga"]
  });
  for (const adminUsername of [undefined, null, "", 123]) {
    const result = invoke(guard, { admin: true, adminUsername });
    assert.equal(result.status, 403);
    assert.equal(result.nextCalled, false);
  }
});

test("only an exact allowlisted admin username is admitted", () => {
  const guard = createAmiAdminGuard({
    enabled: true,
    allowedUsernames: ["Amiga"]
  });
  const result = invoke(guard, { admin: true, adminUsername: "Amiga" });
  assert.equal(result.status, null);
  assert.equal(result.nextCalled, true);
});

test("invalid allowlist entries are ignored and do not grant access", () => {
  const guard = createAmiAdminGuard({
    enabled: true,
    allowedUsernames: ["", null, 42, "   "]
  });
  const result = invoke(guard, { admin: true, adminUsername: "Amiga" });
  assert.equal(result.status, 403);
  assert.equal(result.nextCalled, false);
});
