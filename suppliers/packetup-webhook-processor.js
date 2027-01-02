"use strict";

const { finalizeFailedSupplierOrder } = require("../order-refunds");

async function finishEvent(client, eventId, status, error = null) {
  await client.query(
    "UPDATE supplier_webhook_events SET status=$2,last_error=$3,updated_at=NOW(),processed_at=CASE WHEN $2 IN ('Processed','Failed') THEN NOW() ELSE processed_at END WHERE event_id=$1",
    [eventId, status, error]
  );
}

async function quarantine(client, match, reason) {
  await client.query(
    "UPDATE supplier_orders SET status='Unknown',last_error=$2,updated_at=NOW() WHERE id=$1",
    [match.attempt_id, reason]
  );
  await client.query(
    "UPDATE supplier_order_outbox SET status='Unknown',lease_owner=NULL,lease_expires_at=NULL,last_error=$2,updated_at=NOW() WHERE id=$1",
    [match.outbox_id, reason]
  );
}

function remainingBackupCandidates(payload, orderId, providerId, otherAttempts) {
  let snapshot=payload;
  if(typeof snapshot==="string"){try{snapshot=JSON.parse(snapshot)}catch{return null;}}
  if(!snapshot||Number(snapshot.orderId)!==Number(orderId)||!Array.isArray(snapshot.suppliers)||
     snapshot.suppliers.length<1||snapshot.suppliers.length>20)return null;
  const seen=new Set();
  for(const candidate of snapshot.suppliers){
    const id=Number(candidate?.providerId);
    if(!Number.isSafeInteger(id)||id<1||seen.has(id)||typeof candidate.providerCode!=="string"||!candidate.providerCode.trim()||
       typeof candidate.supplierPackageCode!=="string"||!candidate.supplierPackageCode.trim())return null;
    seen.add(id);
  }
  const current=Number(providerId);
  if(!seen.has(current))return null;
  const attempted=new Set([current]);
  for(const row of otherAttempts){
    const id=Number(row.provider_id);
    if(!Number.isSafeInteger(id)||id<1||!seen.has(id))return null;
    attempted.add(id);
  }
  return snapshot.suppliers.filter(candidate=>!attempted.has(Number(candidate.providerId)));
}

async function processNextPacketUpWebhookEvent(pool) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const claimed = await client.query(`
      SELECT event_id,event_type,payload
      FROM supplier_webhook_events
      WHERE status='Pending'
      ORDER BY received_at,event_id
      FOR UPDATE SKIP LOCKED
      LIMIT 1
    `);
    if (!claimed.rowCount) {
      await client.query("COMMIT");
      return { status: "idle" };
    }

    const row = claimed.rows[0];
    await client.query(
      "UPDATE supplier_webhook_events SET status='Processing',attempts=attempts+1,updated_at=NOW() WHERE event_id=$1 AND status='Pending'",
      [row.event_id]
    );

    let event = row.payload;
    if (typeof event === "string") {
      try { event = JSON.parse(event); } catch (_) { event = null; }
    }
    if (!event || typeof event !== "object" || !event.data || typeof event.data !== "object") {
      await finishEvent(client, row.event_id, "Failed", "WEBHOOK_PAYLOAD_INVALID");
      await client.query("COMMIT");
      return { status: "failed", reason: "invalid_payload" };
    }

    if (row.event_type === "ping" || row.event_type === "balance.credited") {
      await finishEvent(client, row.event_id, "Processed");
      await client.query("COMMIT");
      return { status: "processed", eventId: row.event_id, eventType: row.event_type };
    }

    const reference = event.data.reference;
    const supplierOrderId = event.data.order_id;
    if (typeof reference !== "string" || !reference.trim() ||
        typeof supplierOrderId !== "string" || !supplierOrderId.trim()) {
      await finishEvent(client, row.event_id, "Failed", "WEBHOOK_ORDER_REFERENCE_MISSING");
      await client.query("COMMIT");
      return { status: "failed", reason: "order_reference_missing" };
    }

    const matched = await client.query(`
      SELECT
        so.id AS attempt_id,
        so.provider_id,
        so.order_id,
        so.status AS attempt_status,
        so.supplier_order_id,
        o.status AS order_status,
        outbox.id AS outbox_id,
        outbox.status AS outbox_status,
        outbox.payload AS outbox_payload
      FROM supplier_orders so
      JOIN supplier_providers sp ON sp.id=so.provider_id
      JOIN orders o ON o.id=so.order_id
      JOIN supplier_order_outbox outbox ON outbox.order_id=so.order_id
      WHERE so.idempotency_key=$1
        AND so.supplier_order_id=$2
        AND sp.code='PACKETUP'
      FOR UPDATE OF o,outbox,so
    `, [reference, supplierOrderId]);

    if (!matched.rowCount) {
      await finishEvent(client, row.event_id, "Failed", "SUPPLIER_ATTEMPT_NOT_FOUND");
      await client.query("COMMIT");
      return { status: "failed", reason: "supplier_attempt_not_found" };
    }

    const match = matched.rows[0];
    if (["Completed", "Rejected"].includes(match.order_status)) {
      await finishEvent(client, row.event_id, "Failed", "ORDER_ALREADY_TERMINAL");
      await client.query("COMMIT");
      return { status: "failed", reason: "order_already_terminal", orderId: match.order_id };
    }

    const otherAttempts = await client.query(`
      SELECT id,provider_id,status
      FROM supplier_orders
      WHERE order_id=$1 AND id<>$2
      FOR UPDATE
    `, [match.order_id, match.attempt_id]);
    const hasConflictingAttempt = otherAttempts.rows.some(item =>
      ["Pending", "Submitted", "Processing", "Unknown", "Completed"].includes(item.status)
    );

    if (row.event_type === "order.review" || row.event_type === "order.partially_completed") {
      await quarantine(client, match, "PACKETUP_" + row.event_type.toUpperCase().replace(/[^A-Z]+/g, "_"));
      await finishEvent(client, row.event_id, "Processed", "MANUAL_RECONCILIATION_REQUIRED");
      await client.query("COMMIT");
      return { status: "unknown", reason: "manual_reconciliation_required", orderId: match.order_id };
    }

    if (row.event_type === "order.completed") {
      if (match.attempt_status === "Failed" || match.outbox_status === "Failed" ||
          hasConflictingAttempt || match.outbox_status === "Processing") {
        await quarantine(client, match, "PACKETUP_COMPLETION_CONFLICT_REQUIRES_REVIEW");
        await finishEvent(client, row.event_id, "Processed", "MANUAL_RECONCILIATION_REQUIRED");
        await client.query("COMMIT");
        return { status: "unknown", reason: "completion_conflict", orderId: match.order_id };
      }

      await client.query(`
        UPDATE supplier_orders
        SET status='Completed',completed_at=NOW(),last_error=NULL,updated_at=NOW()
        WHERE id=$1
      `, [match.attempt_id]);
      await client.query(`
        UPDATE supplier_order_outbox
        SET status='Completed',lease_owner=NULL,lease_expires_at=NULL,
            supplier_order_id=$2,last_error=NULL,completed_at=NOW(),updated_at=NOW()
        WHERE id=$1
      `, [match.outbox_id, supplierOrderId]);

      const aggregate = await client.query(`
        SELECT
          COUNT(*) FILTER (WHERE status='Completed')::int AS completed_count,
          COUNT(*) FILTER (WHERE status NOT IN ('Completed','Failed'))::int AS unresolved_count
        FROM supplier_orders
        WHERE order_id=$1
      `, [match.order_id]);
      if (Number(aggregate.rows[0]?.completed_count || 0) > 0 &&
          Number(aggregate.rows[0]?.unresolved_count || 0) === 0) {
        await client.query(
          "UPDATE orders SET status='Completed' WHERE id=$1 AND status IN ('Pending','Processing')",
          [match.order_id]
        );
      }
      await finishEvent(client, row.event_id, "Processed");
      await client.query("COMMIT");
      return { status: "completed", orderId: match.order_id };
    }

    if (row.event_type === "order.failed") {
      // Replays of a previously failed attempt must not mutate the newer backup.
      if (match.attempt_status === "Failed") {
        await finishEvent(client,row.event_id,"Processed");
        await client.query("COMMIT");
        return { status:"ignored",reason:"failure_already_recorded",orderId:match.order_id };
      }
      if (match.attempt_status === "Completed" || match.outbox_status === "Processing" ||
          match.outbox_status === "Pending" || hasConflictingAttempt) {
        await quarantine(client, match, "PACKETUP_FAILURE_CONFLICT_REQUIRES_REVIEW");
        await finishEvent(client, row.event_id, "Processed", "MANUAL_RECONCILIATION_REQUIRED");
        await client.query("COMMIT");
        return { status: "unknown", reason: "failure_conflict", orderId: match.order_id };
      }

      await client.query(`
        UPDATE supplier_orders
        SET status='Failed',completed_at=NULL,last_error='PACKETUP_ORDER_FAILED_WEBHOOK',updated_at=NOW()
        WHERE id=$1
      `, [match.attempt_id]);
      // An authoritative failure permits moving to an unattempted provider
      // captured in the original eligible-supplier snapshot.
      const remaining=remainingBackupCandidates(match.outbox_payload,match.order_id,match.provider_id,otherAttempts.rows);
      if(remaining===null){
        await quarantine(client,match,"SUPPLIER_BACKUP_SNAPSHOT_INVALID");
        await finishEvent(client,row.event_id,"Processed","MANUAL_RECONCILIATION_REQUIRED");
        await client.query("COMMIT");
        return {status:"unknown",reason:"invalid_backup_snapshot",orderId:match.order_id};
      }
      if(remaining.length){
        const queued=await client.query(`
          UPDATE supplier_order_outbox
          SET status='Pending',available_at=NOW(),lease_owner=NULL,lease_expires_at=NULL,
              supplier_order_id=NULL,completed_at=NULL,last_error=NULL,updated_at=NOW()
          WHERE id=$1 AND status IN ('Completed','Unknown')
        `,[match.outbox_id]);
        if(queued.rowCount!==1)throw Error("SUPPLIER_BACKUP_QUEUE_STATE_CHANGED");
        await finishEvent(client,row.event_id,"Processed");
        await client.query("COMMIT");
        return {status:"failed",orderId:match.order_id,retryQueued:true};
      }
      // All eligible candidates exhausted; refund once, atomically.
      const finalization = await finalizeFailedSupplierOrder(client, match.order_id);
      if (finalization.status === "manual_review") {
        await finishEvent(client, row.event_id, "Processed", "MANUAL_RECONCILIATION_REQUIRED");
        await client.query("COMMIT");
        return { status: "unknown", reason: "failure_conflict", orderId: match.order_id };
      }
      if (!["refunded", "already_refunded"].includes(finalization.status)) {
        throw new Error("PACKETUP_REFUND_FINALIZATION_INVALID");
      }
      await finishEvent(client, row.event_id, "Processed");
      await client.query("COMMIT");
      return { status: "failed", orderId: match.order_id, retryQueued: false, refundStatus: finalization.status };
    }

    await finishEvent(client, row.event_id, "Failed", "WEBHOOK_EVENT_UNSUPPORTED");
    await client.query("COMMIT");
    return { status: "failed", reason: "unsupported_event" };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

module.exports = { processNextPacketUpWebhookEvent };
