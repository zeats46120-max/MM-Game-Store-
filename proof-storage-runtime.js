"use strict";

const { createLocalProofStorage, createS3ProofStorage, createProofStorageRouter } = require("./proof-storage");

function createProofStorageRuntime({ uploadDir, env = process.env }) {
  const local = createLocalProofStorage({ uploadDir });
  const driver = String(env.PROOF_STORAGE_DRIVER || "local").trim().toLowerCase();

  if (driver === "local") {
    return { driver, storage: local, close() {} };
  }
  if (driver !== "s3") {
    const error = new Error("PROOF_STORAGE_DRIVER must be local or s3");
    error.code = "PROOF_STORAGE_CONFIG_INVALID";
    throw error;
  }

  const endpoint = String(env.PROOF_S3_ENDPOINT || "").trim();
  const region = String(env.PROOF_S3_REGION || "auto").trim();
  const bucket = String(env.PROOF_S3_BUCKET || "").trim();
  const accessKeyId = String(env.PROOF_S3_ACCESS_KEY_ID || "").trim();
  const secretAccessKey = String(env.PROOF_S3_SECRET_ACCESS_KEY || "");

  let parsedEndpoint;
  try { parsedEndpoint = new URL(endpoint); } catch (_) {}
  if (!parsedEndpoint || parsedEndpoint.protocol !== "https:" ||
      !parsedEndpoint.hostname || parsedEndpoint.username || parsedEndpoint.password ||
      parsedEndpoint.pathname !== "/" || parsedEndpoint.search || parsedEndpoint.hash ||
      !bucket || !region || !accessKeyId || !secretAccessKey) {
    const error = new Error("S3 proof storage configuration is incomplete or invalid");
    error.code = "PROOF_STORAGE_CONFIG_INVALID";
    throw error;
  }

  // Load the SDK only when object storage is explicitly enabled. Local mode
  // remains dependency-light and never needs network access.
  const {
    S3Client, PutObjectCommand, GetObjectCommand,
    HeadObjectCommand, DeleteObjectCommand
  } = require("@aws-sdk/client-s3");
  const { NodeHttpHandler } = require("@smithy/node-http-handler");

  const client = new S3Client({
    endpoint,
    region,
    forcePathStyle: true,
    credentials: { accessKeyId, secretAccessKey },
    maxAttempts: 2,
    requestHandler: new NodeHttpHandler({
      connectionTimeout: 5000,
      requestTimeout: 10000
    })
  });

  const s3 = createS3ProofStorage({
    client,
    bucket,
    commands: { PutObjectCommand, GetObjectCommand, HeadObjectCommand, DeleteObjectCommand }
  });

  return {
    driver,
    storage: createProofStorageRouter({ local, s3, writeDriver: driver }),
    close() { client.destroy(); }
  };
}

module.exports = { createProofStorageRuntime };
