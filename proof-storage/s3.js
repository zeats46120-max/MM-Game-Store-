"use strict";

const {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
  ListObjectsV2Command
} = require("@aws-sdk/client-s3");
const { NodeHttpHandler } = require("@smithy/node-http-handler");

const MAX_PROOF_BYTES = 5 * 1024 * 1024;
const MIME_BY_EXTENSION = Object.freeze({
  jpg: "image/jpeg",
  png: "image/png",
  webp: "image/webp"
});
const KEY_PATTERN = /^proofs\/v1\/[a-f0-9]{48}\.(?:jpg|png|webp)$/;

function proofStorageError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function validateProofKey(key) {
  if (typeof key !== "string" || !KEY_PATTERN.test(key)) {
    throw proofStorageError("PROOF_STORAGE_INVALID_KEY", "Invalid proof object key");
  }
  return key;
}

function validatePutInput({ key, body, contentType, contentLength }) {
  validateProofKey(key);
  if (!Object.hasOwn(MIME_BY_EXTENSION, key.split(".").pop())) {
    throw proofStorageError("PROOF_STORAGE_INVALID_KEY", "Unsupported proof extension");
  }
  const expectedType = MIME_BY_EXTENSION[key.split(".").pop()];
  if (contentType !== expectedType) {
    throw proofStorageError("PROOF_STORAGE_INVALID_CONTENT_TYPE", "Proof content type does not match its key");
  }
  if (!Number.isSafeInteger(contentLength) || contentLength < 1 || contentLength > MAX_PROOF_BYTES) {
    throw proofStorageError("PROOF_STORAGE_INVALID_SIZE", "Proof size must be between 1 byte and 5 MiB");
  }
  if (!Buffer.isBuffer(body) || body.length !== contentLength) {
    throw proofStorageError("PROOF_STORAGE_INVALID_BODY", "Proof body is missing or its size does not match");
  }
}

function isNotFound(error) {
  return error?.name === "NoSuchKey" ||
    error?.name === "NotFound" ||
    error?.code === "NotFound" ||
    error?.$metadata?.httpStatusCode === 404;
}

function createS3ProofStorage({ client, bucket, commands = {} }) {
  if (!client || typeof client.send !== "function") {
    throw new TypeError("An S3-compatible client is required");
  }
  if (typeof bucket !== "string" || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) {
    throw new TypeError("A valid private proof bucket name is required");
  }

  const Command = {
    PutObjectCommand: commands.PutObjectCommand || PutObjectCommand,
    GetObjectCommand: commands.GetObjectCommand || GetObjectCommand,
    HeadObjectCommand: commands.HeadObjectCommand || HeadObjectCommand,
    DeleteObjectCommand: commands.DeleteObjectCommand || DeleteObjectCommand,
    ListObjectsV2Command: commands.ListObjectsV2Command || ListObjectsV2Command
  };

  return Object.freeze({
    async put({ key, body, contentType, contentLength }) {
      validatePutInput({ key, body, contentType, contentLength });
      await client.send(new Command.PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
        ContentLength: contentLength,
        CacheControl: "private, no-store"
      }));
      return { key };
    },

    async get({ key }) {
      validateProofKey(key);
      let result;
      try {
        result = await client.send(new Command.GetObjectCommand({
          Bucket: bucket,
          Key: key
        }));
      } catch (error) {
        if (isNotFound(error)) {
          throw proofStorageError("PROOF_OBJECT_NOT_FOUND", "Proof object was not found");
        }
        throw error;
      }
      if (!result?.Body) {
        throw proofStorageError("PROOF_STORAGE_EMPTY_RESPONSE", "Proof storage returned no object body");
      }
      return {
        body: result.Body,
        contentType: result.ContentType || null,
        contentLength: Number.isSafeInteger(Number(result.ContentLength))
          ? Number(result.ContentLength)
          : null
      };
    },

    async head({ key }) {
      validateProofKey(key);
      let result;
      try {
        result = await client.send(new Command.HeadObjectCommand({
          Bucket: bucket,
          Key: key
        }));
      } catch (error) {
        if (isNotFound(error)) {
          throw proofStorageError("PROOF_OBJECT_NOT_FOUND", "Proof object was not found");
        }
        throw error;
      }
      return {
        contentType: result.ContentType || null,
        contentLength: Number.isSafeInteger(Number(result.ContentLength))
          ? Number(result.ContentLength)
          : null,
        etag: result.ETag || null,
        lastModified: result.LastModified || null
      };
    },

    async list({ continuationToken, maxKeys = 500 } = {}) {
      if (!Number.isSafeInteger(maxKeys) || maxKeys < 1 || maxKeys > 1000) {
        throw new TypeError("Invalid proof object listing page size");
      }
      if (continuationToken != null && (typeof continuationToken !== "string" ||
          continuationToken.length < 1 || continuationToken.length > 4096)) {
        throw new TypeError("Invalid proof object listing continuation token");
      }
      const result = await client.send(new Command.ListObjectsV2Command({
        Bucket: bucket,
        Prefix: "proofs/v1/",
        MaxKeys: maxKeys,
        ...(continuationToken ? { ContinuationToken: continuationToken } : {})
      }));
      if (!result || typeof result.IsTruncated !== "boolean" ||
          (result.Contents != null && !Array.isArray(result.Contents))) {
        throw proofStorageError(
          "PROOF_STORAGE_LIST_RESPONSE_INVALID",
          "Proof storage returned an invalid object listing page"
        );
      }
      const nextContinuationToken = result.NextContinuationToken || null;
      if ((result.IsTruncated && (typeof nextContinuationToken !== "string" ||
            nextContinuationToken.length < 1 || nextContinuationToken.length > 4096)) ||
          (!result.IsTruncated && nextContinuationToken !== null)) {
        throw proofStorageError(
          "PROOF_STORAGE_LIST_TOKEN_INVALID",
          "Proof storage returned inconsistent listing pagination metadata"
        );
      }
      return {
        objects: (result.Contents || []).map(item => ({
          key: item.Key,
          size: Number.isSafeInteger(Number(item.Size)) ? Number(item.Size) : null,
          lastModified: item.LastModified || null
        })),
        isTruncated: result.IsTruncated,
        nextContinuationToken
      };
    },

    async delete({ key }) {
      validateProofKey(key);
      try {
        await client.send(new Command.DeleteObjectCommand({
          Bucket: bucket,
          Key: key
        }));
      } catch (error) {
        if (!isNotFound(error)) throw error;
      }
      return { deleted: true };
    },

    close() {
      client.destroy?.();
    }
  });
}

function createS3ProofStorageFromEnv(env = process.env) {
  const endpoint = String(env.PROOF_S3_ENDPOINT || "");
  const region = String(env.PROOF_S3_REGION || "auto");
  const bucket = String(env.PROOF_S3_BUCKET || "");
  const accessKeyId = String(env.PROOF_S3_ACCESS_KEY_ID || "");
  const secretAccessKey = String(env.PROOF_S3_SECRET_ACCESS_KEY || "");

  let parsedEndpoint;
  try {
    parsedEndpoint = new URL(endpoint);
  } catch (_) {
    throw new Error("PROOF_S3_ENDPOINT must be a valid HTTPS URL");
  }
  if (parsedEndpoint.protocol !== "https:" ||
      parsedEndpoint.username || parsedEndpoint.password ||
      parsedEndpoint.search || parsedEndpoint.hash ||
      (parsedEndpoint.pathname !== "/" && parsedEndpoint.pathname !== "")) {
    throw new Error("PROOF_S3_ENDPOINT must be an HTTPS origin without credentials, path, query, or fragment");
  }
  if (!region || region.length > 64 || !accessKeyId || !secretAccessKey) {
    throw new Error("PROOF_S3_REGION and R2 access credentials are required");
  }

  const client = new S3Client({
    endpoint: parsedEndpoint.origin,
    region,
    forcePathStyle: true,
    credentials: { accessKeyId, secretAccessKey },
    maxAttempts: 2,
    requestHandler: new NodeHttpHandler({
      connectionTimeout: 5000,
      requestTimeout: 15000
    })
  });

  try {
    return createS3ProofStorage({ client, bucket });
  } catch (error) {
    client.destroy();
    throw error;
  }
}

module.exports = {
  MAX_PROOF_BYTES,
  createS3ProofStorage,
  createS3ProofStorageFromEnv,
  validateProofKey
};
