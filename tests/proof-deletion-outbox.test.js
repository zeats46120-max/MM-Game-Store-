"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { Pool } = require("pg");
const {
  ensureProofDeletionOutboxSchema,
  processProofDeletionBatch
} = require("../proof-deletion-outbox");

test("PostgreSQL outbox persists, claims, completes and dead-letters deletion jobs", async () => {
  const connectionString = process.env.DATABASE_URL;
  assert.ok(connectionString, "DATABASE_URL is required for outbox PostgreSQL integration test");
  const pool = new Pool({ connectionString, max: 2 });
  const suffix = require("node:crypto").randomBytes(24).toString("hex");
  const reference = "s3:v1:proofs/v1/" + suffix + ".jpg";
  try {
    await ensureProofDeletionOutboxSchema(pool);
    const inserted = await pool.query(
      `INSERT INTO proof_deletion_outbox(source_table,source_record_id,storage_ref)
       VALUES('wallet_deposits',-1,$1)
       ON CONFLICT(source_table,source_record_id,storage_ref) DO NOTHING
       RETURNING id`,
      [reference]
    );
    assert.equal(inserted.rowCount, 1);

    const calls = [];
    const completed = await processProofDeletionBatch({
      pool,
      storage: { async deleteReference(ref) { calls.push(ref); } },
      batchSize: 5
    });
    assert.deepEqual(completed, { claimed: 1, completed: 1, retried: 0, dead: 0 });
    assert.deepEqual(calls, [reference]);
    const row = await pool.query(
      "SELECT status,attempts,completed_at FROM proof_deletion_outbox WHERE storage_ref=$1",
      [reference]
    );
    assert.equal(row.rows[0].status, "completed");
    assert.equal(Number(row.rows[0].attempts), 1);
    assert.ok(row.rows[0].completed_at);

    const deadRef = "s3:v1:proofs/v1/" + require("node:crypto").randomBytes(24).toString("hex") + ".png";
    await pool.query(
      "INSERT INTO proof_deletion_outbox(source_table,source_record_id,storage_ref) VALUES('wallet_deposits',-1,$1)",
      [deadRef]
    );
    const failed = await processProofDeletionBatch({
      pool,
      storage: { async deleteReference() { const error = new Error("provider response must not be stored"); error.code = "ETIMEDOUT"; throw error; } },
      batchSize: 5,
      maxAttempts: 1
    });
    assert.deepEqual(failed, { claimed: 1, completed: 0, retried: 0, dead: 1 });
    const dead = await pool.query(
      "SELECT status,attempts,last_error_code FROM proof_deletion_outbox WHERE storage_ref=$1",
      [deadRef]
    );
    assert.equal(dead.rows[0].status, "dead");
    assert.equal(Number(dead.rows[0].attempts), 1);
    assert.equal(dead.rows[0].last_error_code, "ETIMEDOUT");
    assert.equal(JSON.stringify(dead.rows[0]).includes("provider response"), false);
  } finally {
    await pool.query("DELETE FROM proof_deletion_outbox WHERE storage_ref = ANY($1::text[])", [
      [reference, "s3:v1:proofs/v1/" + suffix + ".png"]
    ]).catch(() => {});
    await pool.end();
  }
});

test("outbox worker rejects unsafe batch and lease settings", async () => {
  await assert.rejects(
    processProofDeletionBatch({
      pool: { async query() { assert.fail("must validate before database access"); } },
      storage: { async deleteReference() {} },
      batchSize: 1000
    }),
    RangeError
  );
});
