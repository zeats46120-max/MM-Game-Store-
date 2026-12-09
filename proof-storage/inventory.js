"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const { parseProofStorageReference } = require("./references");

const SOURCE_TABLES = Object.freeze(["orders", "wallet_deposits"]);

async function buildProofStorageInventory({ pool, uploadDir, fsImpl = fs }) {
  if (!pool || typeof pool.query !== "function") throw new TypeError("A read-only database pool is required");
  if (typeof uploadDir !== "string" || !uploadDir) throw new TypeError("An uploads directory is required");

  const referencedLocalFiles = new Set();
  const allReferences = new Map();
  const summary = {
    tables: {},
    totalReferences: 0,
    localReferences: 0,
    s3References: 0,
    invalidReferences: 0,
    missingLocalFiles: 0,
    nonRegularLocalTargets: 0,
    duplicateReferences: 0,
    diskFiles: 0,
    diskBytes: 0,
    unreferencedDiskFiles: 0,
    s3ObjectsVerified: false
  };

  for (const table of SOURCE_TABLES) {
    const result = await pool.query(
      "SELECT id,proof_file FROM " + table +
      " WHERE proof_file IS NOT NULL AND proof_file<>'' ORDER BY id"
    );
    summary.tables[table] = result.rowCount;
    summary.totalReferences += result.rowCount;

    for (const row of result.rows) {
      let parsed;
      try {
        parsed = parseProofStorageReference(row.proof_file, table, row.id);
      } catch (_) {
        summary.invalidReferences++;
        continue;
      }

      const previous = allReferences.get(parsed.reference) || 0;
      if (previous > 0) summary.duplicateReferences++;
      allReferences.set(parsed.reference, previous + 1);

      if (parsed.driver === "s3") {
        summary.s3References++;
        continue;
      }

      summary.localReferences++;
      referencedLocalFiles.add(parsed.key);
      let info;
      try {
        info = await fsImpl.lstat(path.join(uploadDir, parsed.key));
      } catch (error) {
        if (error.code === "ENOENT") {
          summary.missingLocalFiles++;
          continue;
        }
        throw error;
      }
      if (!info.isFile() || info.isSymbolicLink()) {
        summary.nonRegularLocalTargets++;
        continue;
      }
    }
  }

  let entries = [];
  try {
    entries = await fsImpl.readdir(uploadDir, { withFileTypes: true });
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    summary.diskFiles++;
    try {
      const info = await fsImpl.lstat(path.join(uploadDir, entry.name));
      if (info.isFile() && !info.isSymbolicLink()) summary.diskBytes += info.size;
    } catch (_) {
      // A concurrently removed file is omitted from the size estimate.
    }
    if (!referencedLocalFiles.has(entry.name)) summary.unreferencedDiskFiles++;
  }

  return summary;
}

module.exports = { buildProofStorageInventory };
