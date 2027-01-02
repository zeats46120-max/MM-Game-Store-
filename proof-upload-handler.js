"use strict";

const fs = require("node:fs/promises");
const { detectProofType } = require("./proof-storage");
const { hashProofBuffer } = require("./wallet-deposit-proof-hash");
const { compensateProofUpload } = require("./proof-upload-compensation");

async function discardUpload(file) {
  if (file?.path) {
    try { await fs.unlink(file.path); } catch (_) {}
  }
}

function createWalletDepositUploadHandler({ pool, getStorage, logger = console }) {
  if (!pool || typeof pool.query !== "function") throw new TypeError("A PostgreSQL pool is required");
  if (typeof getStorage !== "function") throw new TypeError("getStorage is required");

  return async function walletDepositUploadHandler(req, res) {
    let storedReference = null;
    let recordCreated = false;
    try {
      if (!req.file) {
        return res.status(400).json({ error: "ငွေလွှဲ Screenshot တင်ပေးပါ။" });
      }

      const amount = Number(req.body?.amount);
      const payment = String(req.body?.payment || "");
      if (!Number.isSafeInteger(amount) || amount < 5000 || amount > 1000000) {
        await discardUpload(req.file);
        return res.status(400).json({ error: "ငွေဖြည့်ပမာဏသည် 5,000 မှ 1,000,000 MMK အတွင်း ဖြစ်ရပါမည်။" });
      }
      if (!["KBZPay", "WavePay"].includes(payment)) {
        await discardUpload(req.file);
        return res.status(400).json({ error: "KBZPay သို့မဟုတ် WavePay ရွေးပါ။" });
      }

      const storage = getStorage();
      if (!storage || typeof storage.put !== "function") throw new Error("Proof storage is not ready");
      const body = await fs.readFile(req.file.path);
      const contentType = detectProofType(body);
      if (!contentType) {
        await discardUpload(req.file);
        return res.status(400).json({ error: "JPG, PNG သို့မဟုတ် WEBP ပုံအစစ်ကိုသာ တင်နိုင်ပါတယ်။" });
      }

      const proofSha256 = hashProofBuffer(body);
      const duplicate = await pool.query(
        "SELECT id FROM wallet_deposits WHERE proof_sha256=$1 LIMIT 1",
        [proofSha256]
      );
      if (duplicate.rowCount > 0) {
        await discardUpload(req.file);
        return res.status(409).json({ error: "ဒီ Screenshot ကို Deposit တင်ပြီးသားဖြစ်ပါတယ်။" });
      }

      const stored = await storage.put({ body, contentType, contentLength: body.length });
      if (!stored || typeof stored.reference !== "string" || !stored.reference) {
        const error = new Error("Proof storage returned an invalid reference");
        error.code = "INVALID_STORAGE_REFERENCE";
        throw error;
      }
      storedReference = stored.reference;
      await discardUpload(req.file);

      await pool.query(
        "INSERT INTO wallets(customer_id) VALUES($1) ON CONFLICT(customer_id) DO NOTHING",
        [req.session.customerId]
      );
      const inserted = await pool.query(
        `INSERT INTO wallet_deposits(customer_id,amount,payment_method,proof_file,proof_sha256)
         VALUES($1,$2,$3,$4,$5) RETURNING id`,
        [req.session.customerId, amount, payment, storedReference, proofSha256]
      );
      recordCreated = true;
      return res.json({ ok: true, depositId: inserted.rows[0].id });
    } catch (error) {
      await discardUpload(req.file);
      if (storedReference && !recordCreated) {
        // A connection-level failure can happen after PostgreSQL commits the
        // INSERT but before the client receives its response. A later SELECT
        // returning no row is not enough to rule out an in-flight commit.
        // Only a definitive server-side SQL rejection proves this statement
        // did not commit; unknown/connection errors must never delete the proof.
        const originalCode = String(error?.code || "").toUpperCase();
        const definitiveSqlRejection = /^(22|23|42)[0-9A-Z]{3}$/.test(originalCode);
        let safeToCompensate = false;
        if (definitiveSqlRejection) {
          try {
            const persisted = await pool.query(
              "SELECT 1 FROM wallet_deposits WHERE proof_file=$1 LIMIT 1",
              [storedReference]
            );
            if (!Number.isInteger(persisted?.rowCount)) {
              throw Object.assign(new Error("Proof persistence state could not be verified"), {
                code: "PERSISTENCE_CHECK_INVALID"
              });
            }
            safeToCompensate = persisted.rowCount === 0;
          } catch (verificationError) {
            const code = String(verificationError?.code || "PERSISTENCE_CHECK_FAILED")
              .replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 64);
            logger.error?.("PROOF_CLEANUP_DEFERRED", {
              source: "wallet_deposits",
              reason: "persistence_state_unknown",
              errorCode: code
            });
          }
        } else {
          logger.error?.("PROOF_CLEANUP_DEFERRED", {
            source: "wallet_deposits",
            reason: "ambiguous_database_outcome",
            errorCode: originalCode.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 64) || "UNKNOWN"
          });
        }

        if (safeToCompensate) {
          const compensation = await compensateProofUpload({
            storage: getStorage(), pool, reference: storedReference,
            logger: {
              error(message, details) {
                logger.error?.(message, details);
              }
            }
          });
          if (compensation.status === "deferred") {
            logger.error?.("PROOF_CLEANUP_DEFERRED", { source: "wallet_deposits" });
          }
        }
      }
      logger.error?.("Wallet deposit proof upload failed:", String(error.code || "DEPOSIT_UPLOAD_FAILED").slice(0, 64));
      if (!res.headersSent) {
        if (error?.code === "23505" && error?.constraint === "wallet_deposits_proof_sha256_uidx") {
          return res.status(409).json({ error: "ဒီ Screenshot ကို Deposit တင်ပြီးသားဖြစ်ပါတယ်။" });
        }
        return res.status(500).json({ error: "Deposit request failed" });
      }
    }
  };
}

module.exports = { createWalletDepositUploadHandler };
