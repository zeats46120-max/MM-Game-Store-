"use strict";

const path = require("node:path");

const S3_KEY_PATTERN = /^proofs\/v1\/[a-f0-9]{48}\.(?:jpg|png|webp)$/;

function unsafeReference(message) {
  const error = new Error(message);
  error.code = "UNSAFE_REFERENCE";
  return error;
}

function validateS3ObjectKey(key) {
  if (typeof key !== "string" || !S3_KEY_PATTERN.test(key)) {
    throw unsafeReference("Unsafe S3 proof object reference");
  }
  return key;
}

function validateLocalProofReference(value, table = "proof", id = "unknown") {
  const filename = String(value || "");
  if (!filename || path.basename(filename) !== filename ||
      filename.includes("\\") || filename.includes("\0") ||
      filename === "." || filename === ".." ||
      filename.startsWith("s3:")) {
    throw unsafeReference("Unsafe " + table + " proof reference for record " + id);
  }
  return filename;
}

function parseProofStorageReference(value, table, id) {
  const reference = String(value || "");
  if (reference.startsWith("s3:v1:")) {
    return {
      driver: "s3",
      key: validateS3ObjectKey(reference.slice("s3:v1:".length)),
      reference
    };
  }
  if (reference.startsWith("s3:")) {
    throw unsafeReference("Unsupported or malformed proof storage reference");
  }
  return {
    driver: "local",
    key: validateLocalProofReference(reference, table, id),
    reference
  };
}

module.exports = {
  parseProofStorageReference,
  validateLocalProofReference,
  validateS3ObjectKey
};
