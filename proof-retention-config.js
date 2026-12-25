"use strict";

function isProofRetentionCleanupEnabled(env = process.env) {
  return String(env.PROOF_RETENTION_CLEANUP_ENABLED || "").trim().toLowerCase() === "true";
}

module.exports = { isProofRetentionCleanupEnabled };
