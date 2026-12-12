"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createAmiAdminGuard, createAmiAdminGuardFromEnv } = require("../ami-admin-security");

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
    assert.equal(result.status, 404);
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

test("authorization fails closed for truthy non-boolean flags and malformed allowlists", () => {
  for (const enabled of ["true", 1, "1", null]) {
    const guard = createAmiAdminGuard({
      enabled,
      allowedUsernames: ["Amiga"]
    });
    const result = invoke(guard, { admin: true, adminUsername: "Amiga" });
    assert.equal(result.status, 404);
    assert.equal(result.nextCalled, false);
  }

  const guard = createAmiAdminGuard({
    enabled: true,
    allowedUsernames: "Amiga"
  });
  const result = invoke(guard, { admin: true, adminUsername: "Amiga" });
  assert.equal(result.status, 403);
  assert.equal(result.nextCalled, false);
});

test("admin session flag and allowlisted username must match exactly", () => {
  const guard = createAmiAdminGuard({
    enabled: true,
    allowedUsernames: ["Amiga"]
  });

  for (const session of [
    { admin: 1, adminUsername: "Amiga" },
    { admin: "true", adminUsername: "Amiga" },
    { admin: true, adminUsername: "amiga" },
    { admin: true, adminUsername: " Amiga " }
  ]) {
    const result = invoke(guard, session);
    assert.equal(result.status, session.admin === true ? 403 : 401);
    assert.equal(result.nextCalled, false);
  }
});

test("environment configuration keeps AMI disabled unless explicitly enabled", () => {
  for (const env of [
    {},
    { AMI_ADMIN_ENABLED: "TRUE", AMI_ADMIN_USERNAMES: "Amiga" },
    { AMI_ADMIN_ENABLED: "1", AMI_ADMIN_USERNAMES: "Amiga" },
    { AMI_ADMIN_ENABLED: "true" }
  ]) {
    const result = invoke(createAmiAdminGuardFromEnv(env), {
      admin: true,
      adminUsername: "Amiga"
    });
    assert.equal(result.status, 404);
    assert.equal(result.nextCalled, false);
  }
});

test("environment configuration grants only exact usernames from the explicit allowlist", () => {
  const guard = createAmiAdminGuardFromEnv({
    AMI_ADMIN_ENABLED: "true",
    AMI_ADMIN_USERNAMES: "OtherAdmin, Amiga "
  });

  const allowed = invoke(guard, { admin: true, adminUsername: "Amiga" });
  assert.equal(allowed.status, null);
  assert.equal(allowed.nextCalled, true);

  const rejected = invoke(guard, { admin: true, adminUsername: "amiga" });
  assert.equal(rejected.status, 403);
  assert.equal(rejected.nextCalled, false);
});

test("environment configuration rejects absent or malformed allowlist values", () => {
  for (const AMI_ADMIN_USERNAMES of [undefined, "", 123, null]) {
    const guard = createAmiAdminGuardFromEnv({
      AMI_ADMIN_ENABLED: "true",
      AMI_ADMIN_USERNAMES
    });
    const result = invoke(guard, { admin: true, adminUsername: "Amiga" });
    assert.equal(result.status, 403);
    assert.equal(result.nextCalled, false);
  }
});
