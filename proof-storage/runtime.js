"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const { parseProofStorageReference } = require("./references");

const CONTENT_TYPES = Object.freeze({
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp"
});

function extensionDetails(extension) {
  const normalized = String(extension || "").toLowerCase().replace(/^\./, "");
  const contentType = CONTENT_TYPES[normalized];
  if (!contentType) {
    const error = new Error("Unsupported proof image extension");
    error.code = "PROOF_STORAGE_INVALID_CONTENT_TYPE";
    throw error;
  }
  return { extension: normalized, contentType };
}

function createProofStorageRuntime({ driver = "local", uploadDir, storage = null }) {
  if (!["local", "s3"].includes(driver)) {
    throw new TypeError("PROOF_STORAGE_DRIVER must be local or s3");
  }
  if (typeof uploadDir !== "string" || !uploadDir) {
    throw new TypeError("A proof upload directory is required");
  }
  if (driver === "s3" && (!storage || typeof storage.put !== "function" ||
      typeof storage.get !== "function" || typeof storage.delete !== "function")) {
    throw new TypeError("S3 proof storage must implement put, get, and delete");
  }

  return Object.freeze({
    driver,

    async storeUpload({ file, extension }) {
      if (!file || typeof file.path !== "string" || typeof file.filename !== "string" ||
          !/^[a-f0-9]{48}$/.test(file.filename)) {
        throw new TypeError("A Multer-generated temporary proof file is required");
      }
      const details = extensionDetails(extension);
      const filename = file.filename + "." + details.extension;
      if (driver === "local") {
        const finalPath = path.join(uploadDir, filename);
        await fs.rename(file.path, finalPath);
        return { reference: filename, localPath: finalPath, objectKey: null };
      }

      const body = await fs.readFile(file.path);
      if (body.length < 1 || body.length > 5 * 1024 * 1024) {
        const error = new Error("Proof size must be between 1 byte and 5 MiB");
        error.code = "PROOF_STORAGE_INVALID_SIZE";
        throw error;
      }
      const objectExtension = details.extension === "jpeg" ? "jpg" : details.extension;
      const objectKey = "proofs/v1/" + crypto.randomBytes(24).toString("hex") +
        "." + objectExtension;
      try {
        await storage.put({
          key: objectKey,
          body,
          contentType: details.contentType,
          contentLength: body.length
        });
      } catch (error) {
        // A provider timeout can be ambiguous: attach the generated key so the
        // caller can attempt an idempotent delete or persist an orphan intent.
        error.proofObjectKey = objectKey;
        throw error;
      }
      return {
        reference: "s3:v1:" + objectKey,
        localPath: null,
        objectKey
      };
    },

    async openReference({ reference, table = "proof", id = "unknown" }) {
      const parsed = parseProofStorageReference(reference, table, id);
      const extension = path.extname(parsed.key).slice(1).toLowerCase();
      const details = extensionDetails(extension);
      if (parsed.driver === "local") {
        return {
          driver: "local",
          path: path.join(uploadDir, parsed.key),
          contentType: details.contentType
        };
      }
      if (!storage || typeof storage.get !== "function") {
        const error = new Error("S3 proof storage is not configured");
        error.code = "STORAGE_UNAVAILABLE";
        throw error;
      }
      const result = await storage.get({ key: parsed.key });
      if (result.contentType && result.contentType !== details.contentType) {
        result.body?.destroy?.();
        const error = new Error("Stored proof MIME metadata does not match its validated extension");
        error.code = "PROOF_STORAGE_INVALID_METADATA";
        throw error;
      }
      if (result.contentLength !== null && result.contentLength !== undefined &&
          (!Number.isSafeInteger(result.contentLength) ||
           result.contentLength < 1 || result.contentLength > 5 * 1024 * 1024)) {
        result.body?.destroy?.();
        const error = new Error("Stored proof size is outside the allowed range");
        error.code = "PROOF_STORAGE_INVALID_METADATA";
        throw error;
      }
      return {
        driver: "s3",
        body: result.body,
        contentType: details.contentType,
        contentLength: result.contentLength
      };
    },

    async deleteObject({ key }) {
      if (driver !== "s3") {
        throw new Error("Object deletion is available only for S3 storage");
      }
      return storage.delete({ key });
    }
  });
}

module.exports = { createProofStorageRuntime };
