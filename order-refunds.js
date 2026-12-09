"use strict";

async function runOrderRefundLedgerMigration(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS order_refund_ledger (
      order_id INTEGER PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
      customer_id INTEGER NOT NULL REFERENCES customers(id),
      amount BIGINT NOT NULL CHECK(amount > 0),
      wallet_transaction_id INTEGER UNIQUE REFERENCES wallet_transactions(id),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await pool.query(`
    WITH legacy_refunds AS (
      SELECT
        id,
        customer_id,
        amount,
        CASE
          WHEN reference_id LIKE 'ORDER_REFUND:%'
            AND split_part(reference_id,':',1)='ORDER_REFUND'
            AND char_length(split_part(reference_id,':',2)) BETWEEN 1 AND 10
            AND translate(split_part(reference_id,':',2),'0123456789','')=''
          THEN
            CASE
              WHEN split_part(reference_id,':',2)::NUMERIC BETWEEN 1 AND 2147483647
              THEN split_part(reference_id,':',2)::INTEGER
            END
        END AS order_id
      FROM wallet_transactions
      WHERE transaction_type='REFUND'
    )
    INSERT INTO order_refund_ledger(order_id,customer_id,amount,wallet_transaction_id)
    SELECT DISTINCT ON (legacy_refunds.order_id)
      legacy_refunds.order_id,
      legacy_refunds.customer_id,
      legacy_refunds.amount,
      legacy_refunds.id
    FROM legacy_refunds
    JOIN orders ON orders.id=legacy_refunds.order_id
    WHERE legacy_refunds.order_id IS NOT NULL
    ORDER BY legacy_refunds.order_id,legacy_refunds.id ASC
    ON CONFLICT(order_id) DO NOTHING
  `);
}

async function refundOrderOnce(client, order) {
  const orderId = Number(order?.id);
  const customerId = Number(order?.customer_id);
  const amount = String(order?.price ?? "");
  if (!Number.isSafeInteger(orderId) || orderId < 1 ||
      !Number.isSafeInteger(customerId) || customerId < 1 ||
      !/^[1-9][0-9]*$/.test(amount)) {
    throw new Error("INVALID_ORDER_REFUND_DATA");
  }

  const claim = await client.query(`
    INSERT INTO order_refund_ledger(order_id,customer_id,amount)
    VALUES($1,$2,$3)
    ON CONFLICT(order_id) DO NOTHING
    RETURNING order_id
  `, [orderId, customerId, amount]);
  if (!claim.rowCount) return { refunded: false, reason: "already_refunded" };

  await client.query(
    "INSERT INTO wallets(customer_id) VALUES($1) ON CONFLICT(customer_id) DO NOTHING",
    [customerId]
  );
  const wallet = await client.query(
    "UPDATE wallets SET balance=balance+$1,updated_at=NOW() WHERE customer_id=$2 RETURNING balance",
    [amount, customerId]
  );
  if (wallet.rowCount !== 1) throw new Error("ORDER_REFUND_WALLET_UPDATE_FAILED");

  const transaction = await client.query(`
    INSERT INTO wallet_transactions
      (customer_id,transaction_type,amount,reference_id,description)
    VALUES($1,'REFUND',$2,$3,$4)
    RETURNING id
  `, [customerId, amount, "ORDER_REFUND:" + orderId, "Automatic refund for failed supplier order #" + orderId]);

  await client.query(
    "UPDATE order_refund_ledger SET wallet_transaction_id=$1 WHERE order_id=$2",
    [transaction.rows[0].id, orderId]
  );
  return { refunded: true, transactionId: transaction.rows[0].id };
}

/**
 * Must run inside the caller's transaction. Unknown, submitted, processing,
 * or completed supplier attempts block automatic refunds until reconciliation.
 */
async function finalizeFailedSupplierOrder(client, orderId) {
  const id = Number(orderId);
  if (!Number.isSafeInteger(id) || id < 1) throw new TypeError("orderId is invalid");

  const found = await client.query(
    "SELECT id,customer_id,price,status FROM orders WHERE id=$1 FOR UPDATE",
    [id]
  );
  if (!found.rowCount) return { status: "missing" };
  const order = found.rows[0];
  if (order.status === "Completed") return { status: "completed" };
  if (order.status === "Rejected") return { status: "rejected" };

  const attempts = await client.query(
    "SELECT id,status,last_error FROM supplier_orders WHERE order_id=$1 ORDER BY id FOR UPDATE",
    [id]
  );
  for (const attempt of attempts.rows) {
    if (attempt.status === "Pending" &&
        typeof attempt.last_error === "string" &&
        attempt.last_error.endsWith("(HTTP 429)")) {
      await client.query(
        "UPDATE supplier_orders SET status='Failed',updated_at=NOW() WHERE id=$1 AND status='Pending'",
        [attempt.id]
      );
      attempt.status = "Failed";
    }
  }

  const unresolved = attempts.rows.filter(attempt => attempt.status !== "Failed");
  if (unresolved.length) {
    await client.query(`
      UPDATE supplier_order_outbox
      SET status='Unknown',lease_owner=NULL,lease_expires_at=NULL,
          last_error='Supplier outcome requires manual reconciliation; automatic refund blocked',
          updated_at=NOW()
      WHERE order_id=$1 AND status IN ('Pending','Processing','Failed','Unknown')
    `, [id]);
    return { status: "manual_review", unresolvedAttempts: unresolved.length };
  }

  const refund = await refundOrderOnce(client, order);
  await client.query(
    "UPDATE orders SET status='Rejected' WHERE id=$1 AND status NOT IN ('Completed','Rejected')",
    [id]
  );
  await client.query(`
    UPDATE supplier_order_outbox
    SET status='Failed',lease_owner=NULL,lease_expires_at=NULL,
        last_error='All supplier attempts definitively failed; customer refunded',
        updated_at=NOW()
    WHERE order_id=$1
  `, [id]);
  return { status: refund.refunded ? "refunded" : "already_refunded" };
}

module.exports = {
  runOrderRefundLedgerMigration,
  refundOrderOnce,
  finalizeFailedSupplierOrder
};
