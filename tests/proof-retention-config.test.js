"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { isProofRetentionCleanupEnabled } = require("../proof-retention-config");

test("proof retention cleanup is opt-in and requires an explicit true value", () => {
  assert.equal(isProofRetentionCleanupEnabled({}), false);
  assert.equal(isProofRetentionCleanupEnabled({ PROOF_RETENTION_CLEANUP_ENABLED: "" }), false);
  assert.equal(isProofRetentionCleanupEnabled({ PROOF_RETENTION_CLEANUP_ENABLED: "false" }), false);
  assert.equal(isProofRetentionCleanupEnabled({ PROOF_RETENTION_CLEANUP_ENABLED: "1" }), false);
  assert.equal(isProofRetentionCleanupEnabled({ PROOF_RETENTION_CLEANUP_ENABLED: "yes" }), false);
  assert.equal(isProofRetentionCleanupEnabled({ PROOF_RETENTION_CLEANUP_ENABLED: "TRUE" }), true);
  assert.equal(isProofRetentionCleanupEnabled({ PROOF_RETENTION_CLEANUP_ENABLED: " true " }), true);
});
