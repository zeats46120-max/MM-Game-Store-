"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const express = require("express");
const multer = require("multer");

const MiB = 1024 * 1024;
const uploadDirPromise = fs.mkdtemp(path.join(os.tmpdir(), "mmgs-multer-v2-"));
const app = express();
const uploadDirReady = uploadDirPromise.then(uploadDir => {
  const upload = multer({
    storage: multer.diskStorage({
      destination: (_req, _file, callback) => callback(null, uploadDir),
      filename: (_req, _file, callback) => callback(null, crypto.randomBytes(24).toString("hex"))
    }),
    limits: { fileSize: 5 * MiB },
    fileFilter: (_req, file, callback) => callback(
      null,
      ["image/jpeg", "image/png", "image/webp"].includes(file.mimetype)
    )
  });

  app.post("/proof", (req, res) => {
    upload.single("proof")(req, res, async error => {
      if (error) {
        return res.status(error.code === "LIMIT_FILE_SIZE" ? 413 : 400)
          .json({ code: error.code || "UPLOAD_ERROR" });
      }
      if (!req.file) return res.status(400).json({ code: "NO_FILE" });

      let status = 201;
      let payload;
      try {
        const body = await fs.readFile(req.file.path);
        const isJpeg = body.length >= 3 &&
          body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff;
        if (!isJpeg) {
          status = 415;
          payload = { code: "INVALID_SIGNATURE" };
        } else {
          payload = { size: body.length };
        }
      } finally {
        await fs.unlink(req.file.path).catch(() => {});
      }
      return res.status(status).json(payload);
    });
  });
  return uploadDir;
});

let server;
let baseUrl;

test("Multer 2.5.0 exposes the diskStorage and single-file APIs used by the app", async () => {
  assert.equal(require("multer/package.json").version, "2.5.0");
  assert.equal(typeof multer.diskStorage, "function");
  assert.equal(typeof multer, "function");
  const middleware = multer({ storage: multer.diskStorage({}) }).single("proof");
  assert.equal(typeof middleware, "function");
});

test("Multer 2.5.0 accepts a valid JPEG and an exactly 5 MiB upload", async () => {
  await uploadDirReady;
  const small = Buffer.from([0xff, 0xd8, 0xff, 0x00]);
  const smallForm = new FormData();
  smallForm.append("proof", new Blob([small], { type: "image/jpeg" }), "proof.jpg");
  const smallResponse = await fetch(baseUrl + "/proof", { method: "POST", body: smallForm });
  assert.equal(smallResponse.status, 201);
  assert.equal((await smallResponse.json()).size, small.length);

  const exact = Buffer.alloc(5 * MiB);
  exact.set([0xff, 0xd8, 0xff, 0x00]);
  const exactForm = new FormData();
  exactForm.append("proof", new Blob([exact], { type: "image/jpeg" }), "exact.jpg");
  const exactResponse = await fetch(baseUrl + "/proof", { method: "POST", body: exactForm });
  assert.equal(exactResponse.status, 201);
  assert.equal((await exactResponse.json()).size, 5 * MiB);
});

test("Multer 2.5.0 rejects over-limit, unsupported MIME, unexpected field, and invalid signatures", async () => {
  await uploadDirReady;
  const tooLarge = Buffer.alloc(5 * MiB + 1);
  tooLarge.set([0xff, 0xd8, 0xff, 0x00]);
  const largeForm = new FormData();
  largeForm.append("proof", new Blob([tooLarge], { type: "image/jpeg" }), "large.jpg");
  const largeResponse = await fetch(baseUrl + "/proof", { method: "POST", body: largeForm });
  assert.equal(largeResponse.status, 413);
  assert.equal((await largeResponse.json()).code, "LIMIT_FILE_SIZE");

  const badMimeForm = new FormData();
  badMimeForm.append("proof", new Blob([Buffer.from("x")], { type: "text/plain" }), "bad.txt");
  const badMimeResponse = await fetch(baseUrl + "/proof", { method: "POST", body: badMimeForm });
  assert.equal(badMimeResponse.status, 400);
  assert.equal((await badMimeResponse.json()).code, "NO_FILE");

  const wrongFieldForm = new FormData();
  wrongFieldForm.append("other", new Blob([Buffer.from([0xff, 0xd8, 0xff])], { type: "image/jpeg" }), "wrong.jpg");
  const wrongFieldResponse = await fetch(baseUrl + "/proof", { method: "POST", body: wrongFieldForm });
  assert.equal(wrongFieldResponse.status, 400);
  assert.equal((await wrongFieldResponse.json()).code, "LIMIT_UNEXPECTED_FILE");

  const badSignatureForm = new FormData();
  badSignatureForm.append("proof", new Blob([Buffer.from("not-a-jpeg")], { type: "image/jpeg" }), "spoof.jpg");
  const badSignatureResponse = await fetch(baseUrl + "/proof", { method: "POST", body: badSignatureForm });
  assert.equal(badSignatureResponse.status, 415);
  assert.equal((await badSignatureResponse.json()).code, "INVALID_SIGNATURE");

  const files = await fs.readdir(await uploadDirReady);
  assert.deepEqual(files, []);
});

test.before(async () => {
  await uploadDirReady;
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  const dir = await uploadDirPromise;
  await fs.rm(dir, { recursive: true, force: true });
});
