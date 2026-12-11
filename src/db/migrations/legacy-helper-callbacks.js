"use strict";

const PAYLOADS = require("./legacy-sql-payloads");

// These groups are provisional callback building blocks, not frozen migration
// versions or transaction boundaries. The future runner owns transactions.
function group(ids) {
  const statements = ids.map(id => {
    const sql = PAYLOADS[id];
    if (typeof sql !== "string") throw new Error("Missing immutable migration SQL payload: " + id);
    return sql;
  });
  return Object.freeze(statements);
}

const SQL = Object.freeze({
  supplierOutbox: group(["OUT-001", "OUT-002", "OUT-003"]),
  packetUpWebhookInbox: group(["PWI-001", "PWI-002"]),
  wallet: group(Array.from({ length: 16 }, (_, index) => "WAL-" + String(index + 1).padStart(3, "0"))),
  proofRetention: group(Array.from({ length: 5 }, (_, index) => "PRT-" + String(index + 1).padStart(3, "0"))),
  orderRefundLedger: group(["ORF-001", "ORF-002"])
});

function assertTransactionClient(client) {
  // pg.Pool also has query(), but only a checked-out PoolClient has release().
  // Requiring that capability prevents accidental per-query pool connections.
  if (!client || typeof client.query !== "function" || typeof client.release !== "function") {
    throw new TypeError("A checked-out PostgreSQL client with query() and release() is required");
  }
}

async function runStatements(client, statements) {
  assertTransactionClient(client);
  for (const statement of statements) {
    await client.query(statement);
  }
}

async function applySupplierOutboxMigration(client) {
  return runStatements(client, SQL.supplierOutbox);
}

async function applyPacketUpWebhookInboxMigration(client) {
  return runStatements(client, SQL.packetUpWebhookInbox);
}

async function applyWalletMigration(client) {
  assertTransactionClient(client);
  // Preserve the existing transaction-scoped wallet migration lock on this same client.
  await client.query("SELECT pg_advisory_xact_lock(74125,1)");
  return runStatements(client, SQL.wallet);
}

async function applyProofRetentionMigration(client) {
  return runStatements(client, SQL.proofRetention);
}

async function applyOrderRefundLedgerMigration(client) {
  return runStatements(client, SQL.orderRefundLedger);
}

module.exports = Object.freeze({
  applySupplierOutboxMigration,
  applyPacketUpWebhookInboxMigration,
  applyWalletMigration,
  applyProofRetentionMigration,
  applyOrderRefundLedgerMigration
});
