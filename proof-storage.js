"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const MAX_PROOF_BYTES = 5 * 1024 * 1024;
const MIME_EXTENSIONS = Object.freeze({
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp"
});
const LOCAL_REFERENCE = /^(?:[a-f0-9]{16,128}|[A-Za-z0-9_-]{1,128}\.(?:jpe?g|png|webp))$/i;
const OBJECT_KEY = /^proofs\/v1\/[a-f0-9]{48}\.(?:jpg|png|webp)$/;
const S3_REFERENCE_PREFIX = "s3:v1:";

function proofError(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function validatePayload({ body, contentType, contentLength }) {
  if (!Buffer.isBuffer(body)) throw proofError("Proof body must be a Buffer", "INVALID_BODY");
  const extension = MIME_EXTENSIONS[contentType];
  if (!extension) throw proofError("Unsupported proof content type", "INVALID_CONTENT_TYPE");
  if (!Number.isSafeInteger(contentLength) || contentLength < 1 ||
      contentLength > MAX_PROOF_BYTES || contentLength !== body.length) {
    throw proofError("Invalid proof content length", "INVALID_CONTENT_LENGTH");
  }
  return extension;
}

function parseProofReference(reference) {
  if (typeof reference !== "string" || !reference ||
      reference.includes("\\") || reference.includes("\0")) {
    throw proofError("Invalid proof storage reference", "UNSAFE_REFERENCE");
  }
  if (reference.startsWith(S3_REFERENCE_PREFIX)) {
    const key = reference.slice(S3_REFERENCE_PREFIX.length);
    if (!OBJECT_KEY.test(key)) throw proofError("Invalid object proof reference", "UNSAFE_REFERENCE");
    return { driver: "s3", key };
  }
  if (!LOCAL_REFERENCE.test(reference)) {
    throw proofError("Invalid local proof reference", "UNSAFE_REFERENCE");
  }
  return { driver: "local", key: reference };
}

function detectProofType(body) {
  if (!Buffer.isBuffer(body)) return null;
  if (body.length >= 3 && body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff) {
    return "image/jpeg";
  }
  if (body.length >= 8 && body.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    return "image/png";
  }
  if (body.length >= 12 && body.toString("ascii", 0, 4) === "RIFF" &&
      body.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  return null;
}

function createLocalProofStorage({ uploadDir }) {
  if (typeof uploadDir !== "string" || !uploadDir) throw new TypeError("uploadDir is required");

  function localPath(reference) {
    const parsed = parseProofReference(reference);
    if (parsed.driver !== "local") throw proofError("Reference is not local", "WRONG_STORAGE_DRIVER");
    return path.join(uploadDir, parsed.key);
  }

  return {
    driver: "local",
    async put({ body, contentType, contentLength }) {
      const extension = validatePayload({ body, contentType, contentLength });
      if (detectProofType(body) !== contentType) {
        throw proofError("Proof signature does not match content type", "INVALID_SIGNATURE");
      }
      const key = crypto.randomBytes(24).toString("hex") + extension;
      await fs.promises.writeFile(path.join(uploadDir, key), body, { flag: "wx", mode: 0o600 });
      return { reference: key, key };
    },
    async get(reference) {
      const filePath = localPath(reference);
      let stat;
      try { stat = await fs.promises.stat(filePath); }
      catch (error) {
        if (error.code === "ENOENT") throw proofError("Proof not found", "PROOF_NOT_FOUND");
        throw error;
      }
      if (!stat.isFile() || stat.size < 1 || stat.size > MAX_PROOF_BYTES) {
        throw proofError("Stored proof size is invalid", "INVALID_STORED_SIZE");
      }
      const body = await fs.promises.readFile(filePath);
      if (body.length !== stat.size || body.length < 1 || body.length > MAX_PROOF_BYTES) {
        throw proofError("Stored proof size changed or is invalid", "INVALID_STORED_SIZE");
      }
      // Historical Multer uploads used 48-hex filenames without extensions.
      // Detect their actual image type rather than guessing from the filename.
      const contentType = detectProofType(body);
      if (!contentType) throw proofError("Stored proof signature is invalid", "INVALID_STORED_METADATA");
      return { body: require("node:stream").Readable.from([body]), contentType, contentLength: body.length };
    },
    async head(reference) {
      const filePath = localPath(reference);
      let handle;
      try { handle = await fs.promises.open(filePath, "r"); }
      catch (error) {
        if (error.code === "ENOENT") return { exists: false };
        throw error;
      }
      try {
        const stat = await handle.stat();
        const header = Buffer.alloc(12);
        const { bytesRead } = await handle.read(header, 0, header.length, 0);
        const contentType = detectProofType(header.subarray(0, bytesRead));
        return { exists: true, contentLength: stat.size, contentType };
      } finally {
        await handle.close();
      }
    },
    async delete(reference) {
      const filePath = localPath(reference);
      try { await fs.promises.unlink(filePath); }
      catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      return { deleted: true };
    },
    async deleteReference(reference) {
      const parsed = parseProofReference(reference);
      if (parsed.driver !== "local") throw proofError("Reference is not local", "WRONG_STORAGE_DRIVER");
      return this.delete(reference);
    }
  };
}

function createS3ProofStorage({ client, commands, bucket, randomBytes = crypto.randomBytes }) {
  if (!client || !commands || !bucket) throw new TypeError("S3 client, commands, and bucket are required");
  for (const name of ["PutObjectCommand", "GetObjectCommand", "HeadObjectCommand", "DeleteObjectCommand"]) {
    if (typeof commands[name] !== "function") throw new TypeError("Missing S3 command: " + name);
  }

  function objectKey(reference) {
    const parsed = parseProofReference(reference);
    if (parsed.driver !== "s3") throw proofError("Reference is not an object", "WRONG_STORAGE_DRIVER");
    return parsed.key;
  }

  return {
    driver: "s3",
    async put({ body, contentType, contentLength }) {
      const extension = validatePayload({ body, contentType, contentLength });
      if (detectProofType(body) !== contentType) {
        throw proofError("Proof signature does not match content type", "INVALID_SIGNATURE");
      }
      const key = "proofs/v1/" + randomBytes(24).toString("hex") + extension;
      await client.send(new commands.PutObjectCommand({
        Bucket: bucket, Key: key, Body: body, ContentType: contentType,
        ContentLength: contentLength
      }));
      return { reference: S3_REFERENCE_PREFIX + key, key };
    },
    async get(reference) {
      const key = objectKey(reference);
      try {
        const result = await client.send(new commands.GetObjectCommand({ Bucket: bucket, Key: key }));
        const extension = path.extname(key).toLowerCase();
        const expectedType = Object.keys(MIME_EXTENSIONS).find(type => MIME_EXTENSIONS[type] === extension);
        if (!expectedType || result.ContentType !== expectedType) {
          throw proofError("Stored proof metadata is invalid", "INVALID_STORED_METADATA");
        }
        if (!Number.isSafeInteger(result.ContentLength) || result.ContentLength < 1 ||
            result.ContentLength > MAX_PROOF_BYTES) {
          throw proofError("Stored proof size is invalid", "INVALID_STORED_SIZE");
        }

        // Read at most the configured proof limit before returning any bytes to
        // the HTTP layer. This prevents an oversized or truncated object from
        // being streamed to an authenticated download response.
        const chunks = [];
        let total = 0;
        if (Buffer.isBuffer(result.Body) || result.Body instanceof Uint8Array) {
          const chunk = Buffer.from(result.Body);
          total = chunk.length;
          if (total > MAX_PROOF_BYTES) {
            throw proofError("Stored proof exceeds the size limit", "INVALID_STORED_SIZE");
          }
          chunks.push(chunk);
        } else if (result.Body && typeof result.Body[Symbol.asyncIterator] === "function") {
          for await (const value of result.Body) {
            const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
            total += chunk.length;
            if (total > MAX_PROOF_BYTES) {
              throw proofError("Stored proof exceeds the size limit", "INVALID_STORED_SIZE");
            }
            chunks.push(chunk);
          }
        } else {
          throw proofError("Stored proof body is invalid", "INVALID_STORED_BODY");
        }

        if (total !== result.ContentLength) {
          throw proofError("Stored proof length does not match metadata", "INVALID_STORED_SIZE");
        }
        const body = Buffer.concat(chunks, total);
        if (detectProofType(body) !== expectedType) {
          throw proofError("Stored proof signature is invalid", "INVALID_STORED_METADATA");
        }
        return {
          body: require("node:stream").Readable.from([body]),
          contentType: expectedType,
          contentLength: total
        };
      } catch (error) {
        if (error.code === "NoSuchKey" || error.name === "NoSuchKey" ||
            error.$metadata?.httpStatusCode === 404) {
          throw proofError("Proof not found", "PROOF_NOT_FOUND");
        }
        throw error;
      }
    },
    async head(reference) {
      const key = objectKey(reference);
      try {
        const result = await client.send(new commands.HeadObjectCommand({ Bucket: bucket, Key: key }));
        return { exists: true, contentLength: result.ContentLength, contentType: result.ContentType };
      } catch (error) {
        if (error.code === "NotFound" || error.name === "NotFound" ||
            error.code === "NoSuchKey" || error.name === "NoSuchKey" ||
            error.$metadata?.httpStatusCode === 404) return { exists: false };
        throw error;
      }
    },
    async delete(reference) {
      const key = objectKey(reference);
      await client.send(new commands.DeleteObjectCommand({ Bucket: bucket, Key: key }));
      return { deleted: true };
    },
    async deleteReference(reference) {
      const parsed = parseProofReference(reference);
      if (parsed.driver !== "s3") throw proofError("Reference is not an object", "WRONG_STORAGE_DRIVER");
      return this.delete(reference);
    }
  };
}

function createProofStorageRouter({ local, s3, writeDriver = "local" }) {
  if (!local) throw new TypeError("Local proof storage is required for legacy references");
  if (writeDriver !== "local" && writeDriver !== "s3") {
    throw proofError("Invalid proof storage write driver", "STORAGE_CONFIG_INVALID");
  }
  if (writeDriver === "s3" && !s3) {
    throw proofError("Object proof storage is not configured", "STORAGE_NOT_CONFIGURED");
  }
  function backend(reference) {
    const parsed = parseProofReference(reference);
    if (parsed.driver === "local") return local;
    if (!s3) throw proofError("Object proof storage is not configured", "STORAGE_NOT_CONFIGURED");
    return s3;
  }
  const writeBackend = writeDriver === "s3" ? s3 : local;
  return {
    async put(payload) { return writeBackend.put(payload); },
    async get(reference) { return backend(reference).get(reference); },
    async head(reference) { return backend(reference).head(reference); },
    async delete(reference) { return backend(reference).delete(reference); },
    async deleteReference(reference) { return backend(reference).delete(reference); }
  };
}

module.exports = {
  MAX_PROOF_BYTES,
  MIME_EXTENSIONS,
  parseProofReference,
  detectProofType,
  createLocalProofStorage,
  createS3ProofStorage,
  createProofStorageRouter
};
