"use strict";

const { parseProofStorageReference, validateS3ObjectKey } = require("./references");

const TABLES = Object.freeze(["orders", "wallet_deposits"]);
const DEFAULT_MAX_REFERENCES = 100000;
const DEFAULT_MAX_OBJECTS = 100000;

function limitError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

async function reconcileProofStorage({
  pool,
  storage,
  pageSize = 500,
  maxReferences = DEFAULT_MAX_REFERENCES,
  maxObjects = DEFAULT_MAX_OBJECTS
}) {
  if (!pool || typeof pool.query !== "function") throw new TypeError("A read-only database pool is required");
  if (!storage || typeof storage.list !== "function") throw new TypeError("S3 storage listing is required");
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 1000) throw new TypeError("Invalid reconciliation page size");
  if (!Number.isSafeInteger(maxReferences) || maxReferences < 1 || maxReferences > 1000000) throw new TypeError("Invalid reconciliation reference limit");
  if (!Number.isSafeInteger(maxObjects) || maxObjects < 1 || maxObjects > 1000000) throw new TypeError("Invalid reconciliation object limit");

  const referenced = new Set();
  const summary = {
    databaseReferences: 0,
    localReferences: 0,
    s3References: 0,
    invalidReferences: 0,
    duplicateReferences: 0,
    listedObjects: 0,
    unreferencedObjects: 0,
    missingObjects: 0,
    unsupportedObjects: 0,
    pages: 0,
    databasePages: 0,
    mode: "read-only",
    destructiveActions: 0
  };

  for (const table of TABLES) {
    let afterId = "0";
    while (true) {
      const result = await pool.query(
        "SELECT id,proof_file FROM " + table +
        " WHERE proof_file IS NOT NULL AND proof_file<>'' AND id>$1 ORDER BY id LIMIT $2",
        [afterId, pageSize]
      );
      if (!result.rows.length) break;
      summary.databasePages++;
      summary.databaseReferences += result.rows.length;
      if (summary.databaseReferences > maxReferences) {
        throw limitError("PROOF_RECONCILE_REFERENCE_LIMIT", "Database proof reference limit exceeded; reconciliation stopped without a partial report");
      }
      for (const row of result.rows) {
        let parsed;
        try {
          parsed = parseProofStorageReference(row.proof_file, table, row.id);
        } catch (_) {
          summary.invalidReferences++;
          continue;
        }
        if (parsed.driver !== "s3") {
          summary.localReferences++;
          continue;
        }
        summary.s3References++;
        if (referenced.has(parsed.key)) summary.duplicateReferences++;
        referenced.add(parsed.key);
      }
      afterId = result.rows[result.rows.length - 1].id;
      if (result.rows.length < pageSize) break;
    }
  }

  const found = new Set();
  let continuationToken;
  const seenTokens = new Set();
  do {
    const page = await storage.list({ continuationToken, maxKeys: pageSize });
    if (!page || !Array.isArray(page.objects) || typeof page.isTruncated !== "boolean") {
      const error = new Error("Object listing returned an invalid page");
      error.code = "PROOF_STORAGE_LIST_RESPONSE_INVALID";
      throw error;
    }
    summary.pages++;
    for (const item of page.objects) {
      // Count every returned object, including malformed/unsupported keys, so
      // an unexpected bucket listing cannot bypass the total-work limit.
      summary.listedObjects++;
      if (summary.listedObjects > maxObjects) {
        throw limitError("PROOF_RECONCILE_OBJECT_LIMIT", "Bucket object limit exceeded; reconciliation stopped without a partial report");
      }
      if (typeof item.key !== "string" || !item.key.startsWith("proofs/v1/")) {
        summary.unsupportedObjects++;
        continue;
      }
      try {
        validateS3ObjectKey(item.key);
      } catch (_) {
        summary.unsupportedObjects++;
        continue;
      }
      found.add(item.key);
      if (!referenced.has(item.key)) summary.unreferencedObjects++;
    }
    const next = page.nextContinuationToken || null;
    if (!page.isTruncated && next) {
      const error = new Error("Complete object listing unexpectedly returned a continuation token");
      error.code = "PROOF_STORAGE_LIST_TOKEN_UNEXPECTED";
      throw error;
    }
    if (next && seenTokens.has(next)) {
      const error = new Error("Object listing repeated a continuation token");
      error.code = "PROOF_STORAGE_LIST_PAGINATION_LOOP";
      throw error;
    }
    if (next) seenTokens.add(next);
    continuationToken = next;
    if (page.isTruncated && !continuationToken) {
      const error = new Error("Truncated object listing omitted its continuation token");
      error.code = "PROOF_STORAGE_LIST_TOKEN_MISSING";
      throw error;
    }
  } while (continuationToken);

  for (const key of referenced) {
    if (!found.has(key)) summary.missingObjects++;
  }
  return summary;
}

module.exports = {
  reconcileProofStorage,
  DEFAULT_MAX_REFERENCES,
  DEFAULT_MAX_OBJECTS
};
