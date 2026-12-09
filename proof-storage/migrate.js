"use strict";

const fs = require("node:fs/promises");
const fsConstants = require("node:fs").constants;
const path = require("node:path");
const crypto = require("node:crypto");
const { parseProofStorageReference } = require("./references");
const { detectProofImage } = require("./validation");
const { enqueueProofStorageOrphan } = require("../wallet-proof-retention");

const TABLES = Object.freeze(["orders", "wallet_deposits"]);
const CONTENT_TYPES = Object.freeze({
  jpg: "image/jpeg",
  png: "image/png",
  webp: "image/webp"
});

async function migrateLocalProofReferences({
  pool,
  uploadDir,
  storage = null,
  limit = 100,
  dryRun = true,
  fsImpl = fs,
  randomBytes = crypto.randomBytes
}) {
  if (!pool || typeof pool.query !== "function") throw new TypeError("A database pool is required");
  if (typeof uploadDir !== "string" || !uploadDir) throw new TypeError("An uploads directory is required");
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new TypeError("Invalid migration batch size");
  if (!dryRun && (!storage || typeof storage.put !== "function" ||
      typeof storage.head !== "function" || typeof storage.delete !== "function")) {
    throw new TypeError("S3 storage with put, head, and delete is required for apply mode");
  }

  const summary = {
    mode: dryRun ? "dry-run" : "apply",
    scanned: 0,
    alreadyS3: 0,
    eligible: 0,
    migrated: 0,
    missingFiles: 0,
    invalidFiles: 0,
    conflicts: 0,
    failed: 0,
    orphanQueued: 0,
    orphanUnqueued: 0,
    uncertain: 0,
    localFilesKept: true
  };

  async function removeOrQueueOrphan(key) {
    try {
      await storage.delete({ key });
    } catch (_) {
      try {
        await enqueueProofStorageOrphan(pool, "s3:v1:" + key);
        summary.orphanQueued++;
      } catch (_) {
        summary.orphanUnqueued++;
      }
    }
  }

  for (const table of TABLES) {
    let afterId = "0";
    while (true) {
      const result = await pool.query(
        "SELECT id,proof_file FROM " + table +
        " WHERE proof_file IS NOT NULL AND proof_file<>'' AND id>$1 ORDER BY id LIMIT $2",
        [afterId, limit]
      );
      if (!result.rows.length) break;

      for (const row of result.rows) {
      summary.scanned++;
      let reference;
      try {
        reference = parseProofStorageReference(row.proof_file, table, row.id);
      } catch (_) {
        summary.invalidFiles++;
        continue;
      }
      if (reference.driver === "s3") {
        summary.alreadyS3++;
        continue;
      }

      const localPath = path.join(uploadDir, reference.key);
      let fileHandle;
      let body;
      try {
        // O_NOFOLLOW closes the lstat/readFile symlink-swap window on Linux.
        fileHandle = await fsImpl.open(
          localPath,
          fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0)
        );
        const stat = await fileHandle.stat();
        if (!stat.isFile() || stat.size < 1 || stat.size > 5 * 1024 * 1024) {
          summary.invalidFiles++;
          await fileHandle.close();
          continue;
        }
        body = await fileHandle.readFile();
      } catch (error) {
        if (fileHandle) {
          try { await fileHandle.close(); } catch (_) {}
        }
        if (error.code === "ENOENT") {
          summary.missingFiles++;
          continue;
        }
        if (error.code === "ELOOP" || error.code === "EMLINK") {
          summary.invalidFiles++;
          continue;
        }
        throw error;
      } finally {
        if (fileHandle) {
          try { await fileHandle.close(); } catch (_) {}
        }
      }
      const detectedExtension = detectProofImage(body);
      const storedExtension = path.extname(reference.key).slice(1).toLowerCase();
      const extensionMatches = detectedExtension === storedExtension ||
        (storedExtension === "jpeg" && detectedExtension === "jpg");
      if (!detectedExtension || !extensionMatches) {
        summary.invalidFiles++;
        continue;
      }

      summary.eligible++;
      if (dryRun) continue;

      const objectKey = "proofs/v1/" + randomBytes(24).toString("hex") +
        "." + detectedExtension;
      try {
        await storage.put({
          key: objectKey,
          body,
          contentType: CONTENT_TYPES[detectedExtension],
          contentLength: body.length
        });
        const metadata = await storage.head({ key: objectKey });
        if (metadata.contentType !== CONTENT_TYPES[detectedExtension] ||
            metadata.contentLength !== body.length) {
          const error = new Error("Uploaded proof verification failed");
          error.code = "MIGRATION_VERIFY_FAILED";
          throw error;
        }
      } catch (_) {
        await removeOrQueueOrphan(objectKey);
        summary.failed++;
        continue;
      }

      const newReference = "s3:v1:" + objectKey;
      let updated;
      try {
        updated = await pool.query(
          "UPDATE " + table + " SET proof_file=$1 WHERE id=$2 AND proof_file=$3",
          [newReference, row.id, reference.reference]
        );
      } catch (_) {
        // A database connection can fail after PostgreSQL committed the UPDATE.
        // Confirm the reference before deleting the uploaded object; if the
        // confirmation query also fails, preserve the object for reconciliation.
        try {
          const confirmation = await pool.query(
            "SELECT 1 FROM " + table + " WHERE id=$1 AND proof_file=$2",
            [row.id, newReference]
          );
          if (confirmation.rowCount === 1) {
            summary.migrated++;
            continue;
          }
        } catch (_) {
          summary.uncertain++;
          continue;
        }
        await removeOrQueueOrphan(objectKey);
        summary.failed++;
        continue;
      }

      if (updated.rowCount !== 1) {
        await removeOrQueueOrphan(objectKey);
        summary.conflicts++;
        continue;
      }
      summary.migrated++;
      }
      afterId = result.rows[result.rows.length - 1].id;
      if (result.rows.length < limit) break;
    }
  }

  return summary;
}

module.exports = { migrateLocalProofReferences };
