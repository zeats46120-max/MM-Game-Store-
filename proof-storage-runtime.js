"use strict";

const { createLocalProofStorage, createS3ProofStorage, createProofStorageRouter } = require("./proof-storage");

function createProofStorageRuntime({ uploadDir, env = process.env }) {
  const local = createLocalProofStorage({ uploadDir });
  const configuredDriver = String(env.PROOF_STORAGE_DRIVER || "").trim().toLowerCase();
  const isProduction = String(env.NODE_ENV || "").trim().toLowerCase() === "production";
  if (isProduction && (!configuredDriver || configuredDriver === "local")) {
    const error = new Error("Production proof storage must explicitly use a durable S3 or R2 backend");
    error.code = "PROOF_STORAGE_CONFIG_INVALID";
    throw error;
  }
  const driver = configuredDriver || "local";

  if (driver === "local") {
    return { driver, storage: local, close() {} };
  }
  const isR2 = driver === "r2";
  if (!isR2 && driver !== "s3") {
    const error = new Error("PROOF_STORAGE_DRIVER must be local, s3, or r2");
    error.code = "PROOF_STORAGE_CONFIG_INVALID";
    throw error;
  }

  const prefix = isR2 ? "PROOF_R2" : "PROOF_S3";
  const endpoint = String(env[`${prefix}_ENDPOINT`] || "").trim();
  const region = String(env[`${prefix}_REGION`] || (isR2 ? "auto" : "auto")).trim();
  const bucket = String(env[`${prefix}_BUCKET`] || "").trim();
  const accessKeyId = String(env[`${prefix}_ACCESS_KEY_ID`] || "").trim();
  const secretAccessKey = String(env[`${prefix}_SECRET_ACCESS_KEY`] || "");

  let parsedEndpoint;
  try { parsedEndpoint = new URL(endpoint); } catch (_) {}
  const validR2Host = !isR2 || /^[a-z0-9-]+\.r2\.cloudflarestorage\.com$/i.test(parsedEndpoint?.hostname || "");
  if (!parsedEndpoint || parsedEndpoint.protocol !== "https:" ||
      !parsedEndpoint.hostname || parsedEndpoint.username || parsedEndpoint.password ||
      parsedEndpoint.pathname !== "/" || parsedEndpoint.search || parsedEndpoint.hash ||
      !validR2Host || !bucket || !region || !accessKeyId || !secretAccessKey) {
    const error = new Error(`${isR2 ? "R2" : "S3"} proof storage configuration is incomplete or invalid`);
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
    storage: createProofStorageRouter({ local, s3, writeDriver: "s3" }),
    close() { client.destroy(); }
  };
}

module.exports = { createProofStorageRuntime };
