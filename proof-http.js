"use strict";

const { MAX_PROOF_BYTES } = require("./proof-storage");

const PROOF_TABLES = Object.freeze({
  orders: "orders",
  wallet_deposits: "wallet_deposits"
});

function proofHttpError(message, code, status) {
  const error = new Error(message);
  error.code = code;
  error.status = status;
  return error;
}

async function findAuthorizedProofReference({ pool, table, id, session }) {
  const tableName = PROOF_TABLES[table];
  if (!tableName) throw proofHttpError("Unsupported proof source", "PROOF_SOURCE_INVALID", 400);
  if (!Number.isSafeInteger(id) || id < 1) {
    throw proofHttpError("Invalid proof record ID", "PROOF_ID_INVALID", 400);
  }

  let result;
  if (session?.admin) {
    result = await pool.query(
      `SELECT proof_file FROM ${tableName} WHERE id=$1`,
      [id]
    );
  } else if (session?.customerId) {
    result = await pool.query(
      `SELECT proof_file FROM ${tableName} WHERE id=$1 AND customer_id=$2`,
      [id, session.customerId]
    );
  } else {
    throw proofHttpError("Authentication required", "PROOF_ACCESS_UNAUTHENTICATED", 401);
  }

  if (!result.rowCount || !result.rows[0]?.proof_file) {
    throw proofHttpError("Proof not found", "PROOF_NOT_FOUND", 404);
  }
  return String(result.rows[0].proof_file);
}

async function streamPrivateProof(response, storage, reference) {
  if (!response || typeof response.set !== "function" ||
      !storage || typeof storage.get !== "function") {
    throw new TypeError("A response and proof storage backend are required");
  }
  const proof = await storage.get(reference);
  const allowedTypes = new Set(["image/jpeg", "image/png", "image/webp"]);
  if (!proof || !proof.body || typeof proof.body.pipe !== "function" ||
      !allowedTypes.has(proof.contentType) ||
      !Number.isSafeInteger(proof.contentLength) ||
      proof.contentLength < 1 || proof.contentLength > MAX_PROOF_BYTES) {
    throw proofHttpError("Stored proof is invalid", "PROOF_RESPONSE_INVALID", 404);
  }

  response.set("Content-Type", proof.contentType);
  response.set("Content-Length", String(proof.contentLength));
  response.set("X-Content-Type-Options", "nosniff");
  response.set("Cache-Control", "private, no-store");

  await new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      proof.body.removeListener("error", fail);
      response.removeListener("error", fail);
      response.removeListener("finish", finish);
      response.removeListener("close", close);
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const fail = error => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const close = () => {
      if (response.writableFinished) return finish();
      const error = proofHttpError("Proof response closed before completion", "PROOF_RESPONSE_CLOSED", 499);
      // Destroy without forwarding the request error into the source stream:
      // after fail() removes our listeners, destroy(error) could emit an
      // unhandled stream error while the disconnected response is already closed.
      fail(error);
      proof.body.destroy?.();
    };
    proof.body.once("error", fail);
    response.once("error", fail);
    response.once("finish", finish);
    response.once("close", close);
    proof.body.pipe(response);
  });
}

module.exports = { findAuthorizedProofReference, streamPrivateProof };
