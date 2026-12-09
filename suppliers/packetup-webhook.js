"use strict";

const crypto = require("node:crypto");

const MAX_WEBHOOK_BYTES = 1024 * 1024;
const DEFAULT_TOLERANCE_SECONDS = 300;

function normalizeSecrets(secretOrSecrets) {
  const values = Array.isArray(secretOrSecrets) ? secretOrSecrets : [secretOrSecrets];
  if (!values.length || values.length > 2) {
    throw new TypeError("One or two webhook secrets are required");
  }
  return values.map((value, index) => {
    if (typeof value !== "string" || !value.trim() || value.length > 512) {
      throw new TypeError("Webhook secret " + (index + 1) + " is invalid");
    }
    return value.trim();
  });
}

function createWebhookSignature({ secret, timestamp, rawBody }) {
  if (typeof timestamp !== "string" || !/^\d+$/.test(timestamp)) {
    throw new TypeError("Webhook timestamp must be a Unix timestamp in seconds");
  }
  if (!Buffer.isBuffer(rawBody) && !(rawBody instanceof Uint8Array)) {
    throw new TypeError("rawBody must be the original request bytes");
  }
  return crypto.createHmac("sha256", secret)
    .update(timestamp + "\n")
    .update(rawBody)
    .digest("hex");
}

function verifyWebhookSignature({
  secret,
  timestamp,
  rawBody,
  signature,
  now = () => Date.now(),
  toleranceSeconds = DEFAULT_TOLERANCE_SECONDS
} = {}) {
  const secrets = normalizeSecrets(secret);
  if (typeof now !== "function") throw new TypeError("now must be a function");
  if (!Number.isSafeInteger(toleranceSeconds) || toleranceSeconds < 1 || toleranceSeconds > 3600) {
    throw new RangeError("toleranceSeconds must be an integer between 1 and 3600");
  }
  if (typeof timestamp !== "string" || !/^\d{1,12}$/.test(timestamp)) return false;
  const timestampSeconds = Number(timestamp);
  const nowSeconds = Math.floor(now() / 1000);
  if (!Number.isSafeInteger(nowSeconds) || Math.abs(nowSeconds - timestampSeconds) > toleranceSeconds) {
    return false;
  }
  if (!Buffer.isBuffer(rawBody) && !(rawBody instanceof Uint8Array)) return false;
  if (rawBody.byteLength > MAX_WEBHOOK_BYTES) return false;
  if (typeof signature !== "string" || signature.length > 256) return false;

  const supplied = signature.split(",").map(value => value.trim()).filter(value => /^[a-f0-9]{64}$/i.test(value));
  if (!supplied.length) return false;

  const suppliedBuffers = supplied.map(value => Buffer.from(value, "hex"));
  const expectedBuffers = secrets.map(value => Buffer.from(createWebhookSignature({
    secret: value,
    timestamp,
    rawBody
  }), "hex"));

  let matched = false;
  for (const expected of expectedBuffers) {
    for (const candidate of suppliedBuffers) {
      if (crypto.timingSafeEqual(expected, candidate)) matched = true;
    }
  }
  return matched;
}

module.exports = { createWebhookSignature, verifyWebhookSignature };
