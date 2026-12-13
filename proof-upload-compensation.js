"use strict";

const ORPHAN_PROOF_RECORD_ID = -1;

/**
 * Compensate for a proof upload whose database record could not be created.
 * If immediate deletion fails, enqueue a durable retry intent. The negative
 * record ID is a reserved sentinel; the outbox worker only needs the storage
 * reference and source table when deleting an orphan object.
 */
async function compensateProofUpload({ storage, pool, reference, logger = console }) {
  try {
    await storage.deleteReference(reference);
    return { status: "deleted" };
  } catch (deleteError) {
    const deleteCode = String(deleteError?.code || "DELETE_FAILED").slice(0, 64);
    try {
      await pool.query(
        "INSERT INTO proof_deletion_outbox(source_table,source_record_id,storage_ref) " +
        "VALUES('wallet_deposits',$1,$2) ON CONFLICT(source_table,source_record_id,storage_ref) DO NOTHING",
        [ORPHAN_PROOF_RECORD_ID, reference]
      );
      logger.error?.("Proof upload compensation queued for retry:", { errorCode: deleteCode });
      return { status: "queued" };
    } catch (queueError) {
      const queueCode = String(queueError?.code || "OUTBOX_ENQUEUE_FAILED").slice(0, 64);
      logger.error?.("Proof upload compensation could not be queued:", {
        deleteErrorCode: deleteCode,
        queueErrorCode: queueCode
      });
      return { status: "deferred" };
    }
  }
}

module.exports = { ORPHAN_PROOF_RECORD_ID, compensateProofUpload };
