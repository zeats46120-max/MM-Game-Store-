"use strict";

const { parseProofStorageReference } = require("./references");

/**
 * Serialize every S3 proof-reference insert/update with orphan deletion for
 * the same opaque reference. Must be called inside an open PostgreSQL
 * transaction; the xact lock is released automatically at COMMIT/ROLLBACK.
 */
async function lockProofStorageReference(client, storageReference) {
  if (!client || typeof client.query !== "function") {
    throw new TypeError("A PostgreSQL transaction client is required");
  }
  const parsed = parseProofStorageReference(storageReference, "proof", "unknown");
  if (parsed.driver !== "s3") {
    throw new TypeError("Advisory proof locks are only used for S3 references");
  }
  await client.query(
    "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
    [parsed.reference]
  );
  return parsed;
}

module.exports = { lockProofStorageReference };
