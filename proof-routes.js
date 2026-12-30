"use strict";

const { findAuthorizedProofReference, streamPrivateProof } = require("./proof-http");

function createPrivateProofHandler({ pool, sourceTable, getStorage, logger = console }) {
  if (!pool || typeof pool.query !== "function") throw new TypeError("A PostgreSQL pool is required");
  if (!["orders", "wallet_deposits"].includes(sourceTable)) throw new TypeError("Unsupported proof source");
  if (typeof getStorage !== "function") throw new TypeError("getStorage is required");

  return async function privateProofHandler(req, res) {
    try {
      const id = Number(req.params.id);
      if (!Number.isSafeInteger(id) || id < 1) {
        return res.status(400).json({ error: "Invalid proof record ID" });
      }
      const reference = await findAuthorizedProofReference({
        pool, table: sourceTable, id, session: req.session
      });
      const storage = getStorage();
      if (!storage) {
        const error = new Error("Proof storage is not ready");
        error.code = "STORAGE_NOT_CONFIGURED";
        throw error;
      }
      await streamPrivateProof(res, storage, reference);
    } catch (error) {
      const status = error.status || (
        error.code === "PROOF_NOT_FOUND" || error.code === "PROOF_RESPONSE_INVALID" ||
        error.code === "INVALID_STORED_SIZE" || error.code === "INVALID_STORED_METADATA" ? 404 :
        error.code === "STORAGE_NOT_CONFIGURED" ? 503 : 500
      );
      if (!res.headersSent) {
        res.status(status).json({
          error: status === 401 ? "Login လုပ်ပါ။" :
            status === 404 ? "Screenshot မတွေ့ပါ။" : "Screenshot load failed"
        });
      }
      if (status >= 500) {
        logger.error?.("Private proof load failed:", String(error.code || "PROOF_LOAD_FAILED").slice(0, 64));
      }
    }
  };
}

function registerPrivateProofRoutes(app, options) {
  if (!app || typeof app.get !== "function") throw new TypeError("An Express-compatible app is required");
  app.get("/api/orders/:id/proof", createPrivateProofHandler({
    ...options, sourceTable: "orders"
  }));
  app.get("/api/wallet/deposits/:id/proof", createPrivateProofHandler({
    ...options, sourceTable: "wallet_deposits"
  }));
}

module.exports = { createPrivateProofHandler, registerPrivateProofRoutes };
