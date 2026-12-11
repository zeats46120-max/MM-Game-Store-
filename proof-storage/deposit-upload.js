"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { lockProofStorageReference } = require("./reference-lock");

async function discardUpload(file) {
  if (file?.path) {
    try { await fs.promises.unlink(file.path); } catch (_) {}
  }
}

function createDepositProofUploadHandler({
  pool,
  proofRuntime,
  proofStorage = null,
  enqueueProofStorageOrphan,
  detectProofImage,
  logger = console
}) {
  if (!pool || typeof pool.query !== "function") throw new TypeError("A database pool is required");
  if (!proofRuntime || typeof proofRuntime.storeUpload !== "function") throw new TypeError("A proof runtime is required");
  if (typeof detectProofImage !== "function") throw new TypeError("An image validator is required");
  if (typeof enqueueProofStorageOrphan !== "function") throw new TypeError("An orphan queue function is required");

  return async function submitWalletDeposit(request, response) {
    let savedFile = null;
    let savedObjectKey = null;
    let proofInsertStarted = false;
    let proofInsertCompleted = false;
    try {
      if (!request.file) {
        return response.status(400).json({ error: "ငွေလွှဲ Screenshot တင်ပေးပါ။" });
      }

      const amount = Number(request.body.amount);
      const payment = String(request.body.payment || "");
      if (!Number.isSafeInteger(amount) || amount < 5000 || amount > 1000000) {
        await discardUpload(request.file);
        return response.status(400).json({ error: "ငွေဖြည့်ပမာဏသည် 5,000 မှ 1,000,000 MMK အတွင်း ဖြစ်ရပါမည်။" });
      }
      if (!["KBZPay", "WavePay"].includes(payment)) {
        await discardUpload(request.file);
        return response.status(400).json({ error: "KBZPay သို့မဟုတ် WavePay ရွေးပါ။" });
      }

      const head = await fs.promises.readFile(request.file.path);
      const extension = detectProofImage(head);
      if (!extension) {
        await discardUpload(request.file);
        return response.status(400).json({ error: "JPG, PNG သို့မဟုတ် WEBP ပုံအစစ်ကိုသာ တင်နိုင်ပါတယ်။" });
      }

      const storedProof = await proofRuntime.storeUpload({ file: request.file, extension });
      if (storedProof.localPath) {
        request.file.filename = path.basename(storedProof.localPath);
        request.file.path = storedProof.localPath;
        savedFile = request.file;
      } else {
        savedObjectKey = storedProof.objectKey;
        await discardUpload(request.file);
        request.file = null;
      }

      let result;
      if (savedObjectKey) {
        // S3 reference writers and orphan deletion share this transaction lock.
        // If cleanup wins first, HEAD observes the deleted object and no
        // database reference is allowed to be inserted afterward.
        const client = await pool.connect();
        let transactionOpen = false;
        try {
          await client.query("BEGIN");
          transactionOpen = true;
          await lockProofStorageReference(client, storedProof.reference);
          if (!proofStorage || typeof proofStorage.head !== "function") {
            const error = new Error("S3 proof storage HEAD verification is unavailable");
            error.code = "PROOF_STORAGE_HEAD_UNAVAILABLE";
            throw error;
          }
          const metadata = await proofStorage.head({ key: savedObjectKey });
          const expectedContentType = {
            jpg: "image/jpeg", png: "image/png", webp: "image/webp"
          }[extension];
          if (!metadata || metadata.contentType !== expectedContentType ||
              !Number.isSafeInteger(metadata.contentLength) ||
              metadata.contentLength < 1 || metadata.contentLength > 5 * 1024 * 1024) {
            const error = new Error("Uploaded proof object is missing or has invalid metadata");
            error.code = "PROOF_STORAGE_HEAD_INVALID";
            throw error;
          }
          await client.query(
            "INSERT INTO wallets(customer_id) VALUES($1) ON CONFLICT(customer_id) DO NOTHING",
            [request.session.customerId]
          );
          proofInsertStarted = true;
          result = await client.query(
            `INSERT INTO wallet_deposits(customer_id,amount,payment_method,proof_file)
             VALUES($1,$2,$3,$4) RETURNING id`,
            [request.session.customerId, amount, payment, storedProof.reference]
          );
          await client.query("COMMIT");
          transactionOpen = false;
        } catch (error) {
          if (transactionOpen) {
            try { await client.query("ROLLBACK"); } catch (_) {}
          }
          throw error;
        } finally {
          client.release();
        }
      } else {
        await pool.query(
          "INSERT INTO wallets(customer_id) VALUES($1) ON CONFLICT(customer_id) DO NOTHING",
          [request.session.customerId]
        );
        proofInsertStarted = true;
        result = await pool.query(
          `INSERT INTO wallet_deposits(customer_id,amount,payment_method,proof_file)
           VALUES($1,$2,$3,$4) RETURNING id`,
          [request.session.customerId, amount, payment, storedProof.reference]
        );
      }
      proofInsertCompleted = true;
      savedObjectKey = null;
      return response.json({ ok: true, depositId: result.rows[0].id });
    } catch (error) {
      const orphanKey = savedObjectKey || error.proofObjectKey || null;
      const insertOutcomeUncertain = proofInsertStarted && !proofInsertCompleted;
      if (orphanKey && proofStorage && !insertOutcomeUncertain) {
        try {
          await proofStorage.delete({ key: orphanKey });
        } catch (deleteError) {
          try {
            await enqueueProofStorageOrphan(pool, "s3:v1:" + orphanKey);
          } catch (queueError) {
            logger.error("Proof orphan outbox enqueue failed:", {
              errorCode: String(queueError.code || "OUTBOX_FAILED").slice(0, 64)
            });
          }
        }
      } else if (orphanKey && insertOutcomeUncertain) {
        logger.error("Proof insert outcome uncertain; object preserved for reconciliation.");
      }
      if (insertOutcomeUncertain && savedFile) {
        // The INSERT may have committed even if its response was lost. Keep the
        // local proof file so a committed row never points at a deleted file.
        logger.error("Local proof insert outcome uncertain; file preserved for reconciliation.");
      } else {
        await discardUpload(savedFile || request.file);
      }
      logger.error("Deposit request failed:", {
        errorName: String(error.name || "Error").slice(0, 64),
        errorCode: String(error.code || "DEPOSIT_FAILED").slice(0, 64)
      });
      return response.status(500).json({ error: "Deposit request failed" });
    }
  };
}

module.exports = { createDepositProofUploadHandler };
