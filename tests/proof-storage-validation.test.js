"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { detectProofImage, MAX_PROOF_BYTES } = require("../proof-storage/validation");

test("detects JPEG, PNG, and WebP by their actual file signatures", () => {
  assert.equal(detectProofImage(Buffer.from([0xff, 0xd8, 0xff, 0x00])), "jpg");
  assert.equal(detectProofImage(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0])), "png");
  assert.equal(detectProofImage(Buffer.from("RIFF0000WEBPdata")), "webp");
});

test("rejects MIME-only text, truncated signatures, empty files, and files above 5 MiB", () => {
  assert.equal(detectProofImage(Buffer.from("image/jpeg")), null);
  assert.equal(detectProofImage(Buffer.from([0xff, 0xd8])), null);
  assert.equal(detectProofImage(Buffer.alloc(0)), null);
  assert.equal(detectProofImage(Buffer.alloc(MAX_PROOF_BYTES + 1)), null);
  assert.equal(detectProofImage(null), null);
});
