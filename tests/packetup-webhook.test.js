"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createWebhookSignature,
  verifyWebhookSignature
} = require("../suppliers/packetup-webhook");

const rawBody = Buffer.from(
  '{"id":"019a2b3c-4d5e-7f60-8a9b-0c1d2e3f4a5b","type":"order.completed","created_at":"2026-10-28T12:00:42Z","data":{"order_id":"0f8a5c2e-9b1d-4e7a-a3f6-5d2c8e1b7a40","number":10482,"reference":"shop-58213","status":"completed"}}'
);

test("PacketUP webhook HMAC matches the published raw-body test vector", () => {
  assert.equal(
    createWebhookSignature({
      secret: "whsec_example",
      timestamp: "1793088042",
      rawBody
    }),
    "75b3abbd2a60f111d98289f475000a1a00e9cb381a28938bdd48b9d12b14e980"
  );
});

test("verifies a fresh signature against the exact raw request bytes", () => {
  const timestamp = "1793088042";
  const signature = createWebhookSignature({
    secret: "whsec_example",
    timestamp,
    rawBody
  });
  assert.equal(verifyWebhookSignature({
    secret: "whsec_example",
    timestamp,
    rawBody,
    signature,
    now: () => 1793088042000
  }), true);
});

test("accepts either signature during the documented secret rotation window", () => {
  const timestamp = "1793088042";
  const signature = [
    createWebhookSignature({ secret: "whsec_new", timestamp, rawBody }),
    createWebhookSignature({ secret: "whsec_old", timestamp, rawBody })
  ].join(",");
  assert.equal(verifyWebhookSignature({
    secret: ["whsec_new", "whsec_old"],
    timestamp,
    rawBody,
    signature,
    now: () => 1793088042000
  }), true);
});

test("rejects stale, future-dated, malformed, and modified webhook requests", () => {
  const timestamp = "1793088042";
  const signature = createWebhookSignature({
    secret: "whsec_example",
    timestamp,
    rawBody
  });
  const now = () => 1793089000000;

  assert.equal(verifyWebhookSignature({
    secret: "whsec_example", timestamp, rawBody, signature, now
  }), false);
  assert.equal(verifyWebhookSignature({
    secret: "whsec_example", timestamp: "1793089999999", rawBody, signature, now
  }), false);
  assert.equal(verifyWebhookSignature({
    secret: "whsec_example", timestamp: "not-a-time", rawBody, signature, now
  }), false);
  assert.equal(verifyWebhookSignature({
    secret: "whsec_example", timestamp, rawBody: Buffer.from(rawBody.toString() + " "),
    signature, now: () => 1793088042000
  }), false);
  assert.equal(verifyWebhookSignature({
    secret: "whsec_example", timestamp, rawBody, signature: "bad-signature",
    now: () => 1793088042000
  }), false);
});

test("rejects non-raw bodies and payloads above the size limit", () => {
  const timestamp = "1793088042";
  const signature = createWebhookSignature({
    secret: "whsec_example",
    timestamp,
    rawBody
  });
  assert.equal(verifyWebhookSignature({
    secret: "whsec_example",
    timestamp,
    rawBody: rawBody.toString(),
    signature,
    now: () => 1793088042000
  }), false);
  assert.equal(verifyWebhookSignature({
    secret: "whsec_example",
    timestamp,
    rawBody: Buffer.alloc(1024 * 1024 + 1),
    signature,
    now: () => 1793088042000
  }), false);
});

test("rejects more than two secrets and invalid tolerance configuration", () => {
  assert.throws(() => verifyWebhookSignature({
    secret: ["one", "two", "three"],
    timestamp: "1793088042",
    rawBody,
    signature: "0".repeat(64)
  }), /One or two/);
  assert.throws(() => verifyWebhookSignature({
    secret: "whsec_example",
    timestamp: "1793088042",
    rawBody,
    signature: "0".repeat(64),
    toleranceSeconds: 0
  }), /toleranceSeconds/);
});
