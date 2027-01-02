"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { Pool } = require("pg");
const { assertDisposableTestDatabase } = require("./test-database-safety");

if (process.env.DATABASE_URL) {
  assertDisposableTestDatabase(process.env.DATABASE_URL, "customer_order_outbox_test");
}
const {
  ensureProofDeletionOutboxSchema,
  ensureProofRetentionSchema,
  ensureLegacyApprovedProofRetentionSchema,
  enqueueExpiredProofDeletions,
  processProofDeletionBatch
} = require("../proof-deletion-outbox");

test("PostgreSQL retention queues only finalized proofs after 15 days and revalidates before deletion", {
  skip: !process.env.DATABASE_URL && "DATABASE_URL is required for outbox PostgreSQL integration tests",
  timeout: 30000
}, async () => {
  const connectionString = process.env.DATABASE_URL;
  assert.ok(connectionString, "DATABASE_URL is required for outbox PostgreSQL integration test");
  const pool = new Pool({ connectionString, max: 3 });
  const suffix = crypto.randomBytes(12).toString("hex");
  const orderRef = "s3:v1:proofs/v1/" + crypto.randomBytes(24).toString("hex") + ".jpg";
  const depositRef = "s3:v1:proofs/v1/" + crypto.randomBytes(24).toString("hex") + ".png";
  const approvedRef = "s3:v1:proofs/v1/" + crypto.randomBytes(24).toString("hex") + ".webp";
  const approvedTransitionRef = "s3:v1:proofs/v1/" + crypto.randomBytes(24).toString("hex") + ".jpg";
  const pendingRef = "s3:v1:proofs/v1/" + crypto.randomBytes(24).toString("hex") + ".webp";
  const customerEmail = "retention-" + suffix + "@example.invalid";
  let customerId = null;
  let orderId = null;
  let depositId = null;
  let approvedId = null;
  let approvedTransitionId = null;
  let pendingId = null;
  const blankOrderIds = [];
  const blankDepositIds = [];
  try {
    const baseSchema = fs.readFileSync(path.join(__dirname, "../migrations/0001_base_schema.sql"), "utf8");
    await pool.query(baseSchema);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS wallet_deposits (
        id SERIAL PRIMARY KEY,
        customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
        amount BIGINT NOT NULL,
        payment_method TEXT NOT NULL,
        proof_file TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'Pending',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        reviewed_at TIMESTAMPTZ
      )
    `);
    await ensureProofDeletionOutboxSchema(pool);

    const customer = await pool.query(
      `INSERT INTO customers(username,email,password_hash,referral_code)
       VALUES($1,$2,'test-hash',$3) RETURNING id`,
      ["rt-" + suffix, customerEmail, "RET" + suffix.toUpperCase()]
    );
    customerId = customer.rows[0].id;

    const order = await pool.query(
      `INSERT INTO orders(game_name,package_name,price,player_id,payment,proof_file,status,created_at)
       VALUES('Retention Test','Test Package',1000,'test-player','Wallet',$1,'Completed',NOW()-INTERVAL '16 days')
       RETURNING id`,
      [orderRef]
    );
    orderId = order.rows[0].id;

    const deposit = await pool.query(
      `INSERT INTO wallet_deposits(customer_id,amount,payment_method,proof_file,status,created_at,reviewed_at)
       VALUES($1,5000,'KBZPay',$2,'Rejected',NOW()-INTERVAL '16 days',NOW()-INTERVAL '16 days')
       RETURNING id`,
      [customerId, depositRef]
    );
    depositId = deposit.rows[0].id;

    const approved = await pool.query(
      `INSERT INTO wallet_deposits(customer_id,amount,payment_method,proof_file,status,created_at,reviewed_at)
       VALUES($1,5000,'KBZPay',$2,'Approved',NOW()-INTERVAL '16 days',NOW()-INTERVAL '16 days')
       RETURNING id`,
      [customerId, approvedRef]
    );
    approvedId = approved.rows[0].id;

    const pending = await pool.query(
      `INSERT INTO wallet_deposits(customer_id,amount,payment_method,proof_file,status,created_at)
       VALUES($1,5000,'KBZPay',$2,'Pending',NOW()-INTERVAL '40 days')
       RETURNING id`,
      [customerId, pendingRef]
    );
    pendingId = pending.rows[0].id;

    await ensureProofRetentionSchema(pool);
    await ensureLegacyApprovedProofRetentionSchema(pool);
    const approvedRetention = await pool.query(
      "SELECT proof_retention_at FROM wallet_deposits WHERE id=$1",
      [approvedId]
    );
    assert.ok(new Date(approvedRetention.rows[0].proof_retention_at).getTime() <= Date.now() - 15 * 24 * 60 * 60 * 1000,
      "legacy Approved deposits must retain their original reviewed_at retention clock");
    const approvedTransition = await pool.query(
      `INSERT INTO wallet_deposits(customer_id,amount,payment_method,proof_file,status)
       VALUES($1,5000,'KBZPay',$2,'Pending') RETURNING id`,
      [customerId, approvedTransitionRef]
    );
    approvedTransitionId = approvedTransition.rows[0].id;
    await pool.query("UPDATE wallet_deposits SET status='Approved',reviewed_at=NOW() WHERE id=$1", [approvedTransitionId]);
    const transitionRetention = await pool.query(
      "SELECT proof_retention_at FROM wallet_deposits WHERE id=$1",
      [approvedTransitionId]
    );
    assert.ok(new Date(transitionRetention.rows[0].proof_retention_at).getTime() > Date.now() - 60000,
      "transitioning a deposit to legacy Approved must start its retention clock");
    const retentionTriggersBefore = await pool.query(
      `SELECT c.relname AS table_name,t.tgname,t.oid::text AS oid
       FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid
       WHERE c.relname IN ('orders','wallet_deposits')
         AND t.tgname IN ('orders_proof_retention_timestamp','wallet_deposits_proof_retention_timestamp')
         AND NOT t.tgisinternal
       ORDER BY c.relname,t.tgname`
    );
    const constraintBefore = await pool.query(
      "SELECT oid::text AS oid FROM pg_constraint WHERE conrelid='proof_deletion_outbox'::regclass AND conname='proof_deletion_outbox_status_check'"
    );
    await ensureProofDeletionOutboxSchema(pool);
    await ensureProofRetentionSchema(pool);
    await ensureLegacyApprovedProofRetentionSchema(pool);
    const constraintAfter = await pool.query(
      "SELECT oid::text AS oid FROM pg_constraint WHERE conrelid='proof_deletion_outbox'::regclass AND conname='proof_deletion_outbox_status_check'"
    );
    assert.equal(constraintAfter.rows[0]?.oid, constraintBefore.rows[0]?.oid,
      "repeated startup migrations must not drop and recreate an already-correct outbox status constraint");
    const retentionTriggersAfter = await pool.query(
      `SELECT c.relname AS table_name,t.tgname,t.oid::text AS oid
       FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid
       WHERE c.relname IN ('orders','wallet_deposits')
         AND t.tgname IN ('orders_proof_retention_timestamp','wallet_deposits_proof_retention_timestamp')
         AND NOT t.tgisinternal
       ORDER BY c.relname,t.tgname`
    );
    assert.deepEqual(retentionTriggersAfter.rows, retentionTriggersBefore.rows,
      "repeated startup must not replace existing proof-retention triggers");
    // Re-running startup migration must not rewrite non-finalized rows whose
    // retention timestamp is already NULL.
    const pendingBefore = await pool.query(
      "SELECT xmin::text AS version FROM wallet_deposits WHERE id=$1",
      [pendingId]
    );
    await ensureProofRetentionSchema(pool);
    const pendingAfter = await pool.query(
      "SELECT xmin::text AS version FROM wallet_deposits WHERE id=$1",
      [pendingId]
    );
    assert.equal(pendingAfter.rows[0].version, pendingBefore.rows[0].version,
      "repeated retention migration must not create needless row versions for already-null timestamps");

    // Existing records without a trustworthy finalization timestamp get a
    // fresh 15-day window; set these fixtures to aged timestamps explicitly.
    await pool.query(
      "UPDATE orders SET proof_retention_at=NOW()-INTERVAL '16 days' WHERE id=$1",
      [orderId]
    );
    await pool.query(
      "UPDATE wallet_deposits SET proof_retention_at=NOW()-INTERVAL '16 days' WHERE id=$1",
      [depositId]
    );
    // Legacy rows can have an empty or whitespace-only proof_file. They are
    // historical financial records, not storage references to enqueue.
    for (const blank of ["", " \t\n "]) {
      const blankOrder = await pool.query(
        `INSERT INTO orders(game_name,package_name,price,player_id,payment,proof_file,status)
         VALUES('Retention Test','Blank Proof',1000,$1,'Wallet',$2,'Completed') RETURNING id`,
        ["blank-" + suffix, blank]
      );
      const blankOrderId = blankOrder.rows[0].id;
      blankOrderIds.push(blankOrderId);
      await pool.query("UPDATE orders SET proof_retention_at=NOW()-INTERVAL '16 days' WHERE id=$1", [blankOrderId]);
      const blankDeposit = await pool.query(
        `INSERT INTO wallet_deposits(customer_id,amount,payment_method,proof_file,status)
         VALUES($1,5000,'KBZPay',$2,'Rejected') RETURNING id`,
        [customerId, blank]
      );
      const blankDepositId = blankDeposit.rows[0].id;
      blankDepositIds.push(blankDepositId);
      await pool.query("UPDATE wallet_deposits SET proof_retention_at=NOW()-INTERVAL '16 days' WHERE id=$1", [blankDepositId]);
    }
    assert.equal(await enqueueExpiredProofDeletions(pool), 3,
      "legacy blank and whitespace-only proof references must not be queued");
    const blankJobs = await pool.query(
      `SELECT id FROM proof_deletion_outbox
       WHERE (source_table='orders' AND source_record_id=ANY($1::bigint[]))
          OR (source_table='wallet_deposits' AND source_record_id=ANY($2::bigint[]))`,
      [blankOrderIds, blankDepositIds]
    );
    assert.equal(blankJobs.rowCount, 0);

    const queued = await pool.query(
      "SELECT source_table,source_record_id,storage_ref,status FROM proof_deletion_outbox WHERE storage_ref=ANY($1::text[]) ORDER BY source_table,source_record_id",
      [[orderRef, depositRef, approvedRef, pendingRef]]
    );
    assert.equal(queued.rowCount, 3);
    assert.equal(queued.rows.some(row => row.storage_ref === pendingRef), false);
    assert.ok(queued.rows.some(row => row.storage_ref === approvedRef),
      "legacy Approved deposits must be queued after their 15-day retention window");

    // Replacing a proof on an already-finalized record must restart its own
    // retention window; an old timestamp must not delete a newly uploaded file.
    const replacementOldRef = "s3:v1:proofs/v1/" + crypto.randomBytes(24).toString("hex") + ".jpg";
    const replacementNewRef = "s3:v1:proofs/v1/" + crypto.randomBytes(24).toString("hex") + ".jpg";
    const replacement = await pool.query(
      `INSERT INTO orders(game_name,package_name,price,player_id,payment,proof_file,status)
       VALUES('Retention Test','Replacement Package',1000,'replacement-player','Wallet',$1,'Completed')
       RETURNING id`,
      [replacementOldRef]
    );
    const replacementOrderId = replacement.rows[0].id;
    await pool.query(
      "UPDATE orders SET proof_retention_at=NOW()-INTERVAL '16 days' WHERE id=$1",
      [replacementOrderId]
    );
    await pool.query(
      "UPDATE orders SET proof_file=$1 WHERE id=$2",
      [replacementNewRef, replacementOrderId]
    );
    const replacementTimestamp = await pool.query(
      "SELECT proof_retention_at FROM orders WHERE id=$1",
      [replacementOrderId]
    );
    assert.ok(new Date(replacementTimestamp.rows[0].proof_retention_at).getTime() > Date.now() - 60000,
      "replacing a finalized proof must restart the 15-day retention window");
    const replacementQueue = await pool.query(
      "SELECT id FROM proof_deletion_outbox WHERE storage_ref=$1",
      [replacementNewRef]
    );
    assert.equal(replacementQueue.rowCount, 0);

    // If a record becomes pending again after it was queued, the worker must
    // cancel that job instead of deleting the proof.
    await pool.query("UPDATE wallet_deposits SET status='Pending' WHERE id=$1", [depositId]);

    const deleted = [];
    const result = await processProofDeletionBatch({
      pool,
      storage: { async deleteReference(ref) { deleted.push(ref); } },
      batchSize: 10
    });
    assert.deepEqual(result, { claimed: 3, completed: 2, cancelled: 1, retried: 0, dead: 0 });
    assert.deepEqual([...deleted].sort(), [orderRef, approvedRef].sort());

    const states = await pool.query(
      "SELECT storage_ref,status FROM proof_deletion_outbox WHERE storage_ref=ANY($1::text[])",
      [[orderRef, depositRef, approvedRef]]
    );
    assert.equal(states.rows.find(row => row.storage_ref === orderRef).status, "completed");
    assert.equal(states.rows.find(row => row.storage_ref === approvedRef).status, "completed");
    assert.equal(states.rows.find(row => row.storage_ref === depositRef).status, "cancelled");

    // A later sweep must leave a successfully completed deletion terminal.
    assert.equal(await enqueueExpiredProofDeletions(pool), 0,
      "completed proof deletion jobs must not be reset to pending by later sweeps");
    const completedAgain = await pool.query(
      "SELECT status,attempts,completed_at FROM proof_deletion_outbox WHERE storage_ref=$1",
      [orderRef]
    );
    assert.equal(completedAgain.rows[0].status, "completed");
    assert.ok(completedAgain.rows[0].completed_at);

    // A cancelled job must be eligible for a fresh retention cycle when the
    // same finalized record later becomes eligible again with the same proof.
    await pool.query("UPDATE wallet_deposits SET status='Rejected' WHERE id=$1", [depositId]);
    await pool.query(
      "UPDATE wallet_deposits SET proof_retention_at=NOW()-INTERVAL '16 days' WHERE id=$1",
      [depositId]
    );
    assert.equal(await enqueueExpiredProofDeletions(pool), 1);
    const requeued = await pool.query(
      "SELECT status,attempts,locked_until,last_error_code,completed_at FROM proof_deletion_outbox WHERE storage_ref=$1",
      [depositRef]
    );
    assert.equal(requeued.rows[0].status, "pending");
    assert.equal(Number(requeued.rows[0].attempts), 0);
    assert.equal(requeued.rows[0].locked_until, null);
    assert.equal(requeued.rows[0].last_error_code, null);
    assert.equal(requeued.rows[0].completed_at, null);

    const deletedAfterRequeue = [];
    const secondPass = await processProofDeletionBatch({
      pool,
      storage: { async deleteReference(ref) { deletedAfterRequeue.push(ref); } },
      batchSize: 10
    });
    assert.deepEqual(secondPass, { claimed: 1, completed: 1, cancelled: 0, retried: 0, dead: 0 });
    assert.deepEqual(deletedAfterRequeue, [depositRef]);
  } finally {
    await pool.query("DELETE FROM proof_deletion_outbox WHERE storage_ref=ANY($1::text[])", [
      [orderRef, depositRef, approvedRef, pendingRef]
    ]).catch(() => {});
    await pool.query(`DELETE FROM proof_deletion_outbox WHERE (source_table='orders' AND source_record_id=ANY($1::bigint[])) OR (source_table='wallet_deposits' AND source_record_id=ANY($2::bigint[]))`, [blankOrderIds, blankDepositIds]).catch(() => {});
    await pool.query("DELETE FROM orders WHERE id=ANY($1::bigint[])", [blankOrderIds]).catch(() => {});
    await pool.query("DELETE FROM wallet_deposits WHERE id=ANY($1::bigint[])", [blankDepositIds]).catch(() => {});
    await pool.query("DELETE FROM orders WHERE proof_file LIKE 's3:v1:proofs/v1/%' AND player_id='replacement-player'").catch(() => {});
    if (orderId) await pool.query("DELETE FROM orders WHERE id=$1", [orderId]).catch(() => {});
    if (depositId) await pool.query("DELETE FROM wallet_deposits WHERE id=$1", [depositId]).catch(() => {});
    if (approvedId) await pool.query("DELETE FROM wallet_deposits WHERE id=$1", [approvedId]).catch(() => {});
    if (approvedTransitionId) await pool.query("DELETE FROM wallet_deposits WHERE id=$1", [approvedTransitionId]).catch(() => {});
    if (pendingId) await pool.query("DELETE FROM wallet_deposits WHERE id=$1", [pendingId]).catch(() => {});
    if (customerId) await pool.query("DELETE FROM customers WHERE id=$1", [customerId]).catch(() => {});
    await pool.end();
  }
});

test("orphan compensation jobs can be retried and terminally dead-lettered", {
  skip: !process.env.DATABASE_URL && "DATABASE_URL is required for outbox PostgreSQL integration tests",
  timeout: 30000
}, async () => {
  const connectionString = process.env.DATABASE_URL;
  assert.ok(connectionString, "DATABASE_URL is required for outbox PostgreSQL integration test");
  const pool = new Pool({ connectionString, max: 2 });
  const suffix = crypto.randomBytes(24).toString("hex");
  const reference = "s3:v1:proofs/v1/" + suffix + ".jpg";
  try {
    await ensureProofDeletionOutboxSchema(pool);
    await ensureProofRetentionSchema(pool);
    await pool.query(
      `INSERT INTO proof_deletion_outbox(source_table,source_record_id,storage_ref)
       VALUES('wallet_deposits',-1,$1)`,
      [reference]
    );
    const calls = [];
    const completed = await processProofDeletionBatch({
      pool,
      storage: { async deleteReference(ref) { calls.push(ref); } },
      batchSize: 5
    });
    assert.deepEqual(completed, { claimed: 1, completed: 1, cancelled: 0, retried: 0, dead: 0 });
    assert.deepEqual(calls, [reference]);

    const deadRef = "s3:v1:proofs/v1/" + crypto.randomBytes(24).toString("hex") + ".png";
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
    assert.deepEqual(failed, { claimed: 1, completed: 0, cancelled: 0, retried: 0, dead: 1 });
    const dead = await pool.query(
      "SELECT status,attempts,last_error_code FROM proof_deletion_outbox WHERE storage_ref=$1",
      [deadRef]
    );
    assert.equal(dead.rows[0].status, "dead");
    assert.equal(Number(dead.rows[0].attempts), 1);
    assert.equal(dead.rows[0].last_error_code, "ETIMEDOUT");
    assert.equal(JSON.stringify(dead.rows[0]).includes("provider response"), false);
  } finally {
    await pool.query("DELETE FROM proof_deletion_outbox WHERE storage_ref LIKE 's3:v1:proofs/v1/%' AND source_record_id=-1").catch(() => {});
    await pool.end();
  }
});

test("worker uses PostgreSQL time for the final 15-day retention boundary", {
  skip: !process.env.DATABASE_URL && "DATABASE_URL is required for outbox PostgreSQL integration tests",
  timeout: 30000
}, async () => {
  const connectionString = process.env.DATABASE_URL;
  assert.ok(connectionString, "DATABASE_URL is required for outbox PostgreSQL integration test");
  const pool = new Pool({ connectionString, max: 2 });
  const suffix = crypto.randomBytes(12).toString("hex");
  const reference = "s3:v1:proofs/v1/" + crypto.randomBytes(24).toString("hex") + ".jpg";
  const playerId = "clock-skew-" + suffix;
  let orderId = null;
  const originalNow = Date.now;
  try {
    await pool.query(fs.readFileSync(path.join(__dirname, "../migrations/0001_base_schema.sql"), "utf8"));
    await ensureProofDeletionOutboxSchema(pool);
    await ensureProofRetentionSchema(pool);
    const order = await pool.query(
      `INSERT INTO orders(game_name,package_name,price,player_id,payment,proof_file,status)
       VALUES('Clock Test','Clock Test Package',1000,$1,'Wallet',$2,'Completed') RETURNING id`,
      [playerId, reference]
    );
    orderId = order.rows[0].id;
    await pool.query("UPDATE orders SET proof_retention_at=NOW()-INTERVAL '14 days' WHERE id=$1", [orderId]);
    await pool.query(
      "INSERT INTO proof_deletion_outbox(source_table,source_record_id,storage_ref) VALUES('orders',$1,$2)",
      [orderId, reference]
    );

    // Simulate an application host clock far ahead of PostgreSQL. The worker
    // must still honor the database's 15-day retention boundary.
    Date.now = () => originalNow() + 90 * 24 * 60 * 60 * 1000;
    const deleted = [];
    const result = await processProofDeletionBatch({
      pool,
      storage: { async deleteReference(ref) { deleted.push(ref); } },
      batchSize: 5
    });
    assert.deepEqual(result, { claimed: 1, completed: 0, cancelled: 1, retried: 0, dead: 0 });
    assert.deepEqual(deleted, []);
    const state = await pool.query(
      "SELECT status FROM proof_deletion_outbox WHERE storage_ref=$1",
      [reference]
    );
    assert.equal(state.rows[0].status, "cancelled");
  } finally {
    Date.now = originalNow;
    await pool.query("DELETE FROM proof_deletion_outbox WHERE storage_ref=$1", [reference]).catch(() => {});
    if (orderId) await pool.query("DELETE FROM orders WHERE id=$1", [orderId]).catch(() => {});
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


test("upgrades the existing staging outbox schema and preserves retry scheduling", {
  skip: !process.env.DATABASE_URL && "DATABASE_URL is required for outbox PostgreSQL integration tests",
  timeout: 30000
}, async () => {
  const connectionString = process.env.DATABASE_URL;
  assert.ok(connectionString, "DATABASE_URL is required for outbox PostgreSQL integration test");
  const rootPool = new Pool({ connectionString, max: 2 });
  const schema = "legacy_outbox_" + crypto.randomBytes(8).toString("hex");
  let legacyPool;
  try {
    await rootPool.query('CREATE SCHEMA "' + schema + '"');
    await rootPool.query('CREATE TABLE "' + schema + '".orders (' +
      "id BIGSERIAL PRIMARY KEY,status TEXT NOT NULL,proof_file TEXT,created_at TIMESTAMPTZ DEFAULT NOW())");
    await rootPool.query('CREATE TABLE "' + schema + '".wallet_deposits (' +
      "id BIGSERIAL PRIMARY KEY,status TEXT NOT NULL,proof_file TEXT,reviewed_at TIMESTAMPTZ,created_at TIMESTAMPTZ DEFAULT NOW())");
    await rootPool.query('CREATE TABLE "' + schema + '".proof_deletion_outbox (' +
      "id BIGSERIAL PRIMARY KEY," +
      "source_table TEXT NOT NULL CHECK (source_table IN ('orders','wallet_deposits'))," +
      "source_record_id BIGINT NOT NULL," +
      "storage_ref TEXT NOT NULL," +
      "attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0)," +
      "last_error_code TEXT," +
      "next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW()," +
      "created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()," +
      "UNIQUE(source_table,source_record_id,storage_ref))");
    const scheduledAt = new Date(Date.now() - 60000);
    await rootPool.query(
      'INSERT INTO "' + schema + '".proof_deletion_outbox(source_table,source_record_id,storage_ref,attempts,next_attempt_at) VALUES($1,$2,$3,$4,$5)',
      ["orders", 404, "legacy-proof-reference", 3, scheduledAt]
    );
    legacyPool = new Pool({
      connectionString,
      max: 2,
      options: "-c search_path=" + schema
    });
    // Fresh-schema regression: the CREATE TABLE path must permit the
    // worker's cancelled terminal state, not only the legacy-upgrade path.
    const freshSchema = "fresh_outbox_" + crypto.randomBytes(8).toString("hex");
    await rootPool.query('CREATE SCHEMA "' + freshSchema + '"');
    const freshPool = new Pool({
      connectionString,
      max: 1,
      options: "-c search_path=" + freshSchema
    });
    try {
      await ensureProofDeletionOutboxSchema(freshPool);
      const freshConstraint = await freshPool.query(
        "SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid='proof_deletion_outbox'::regclass AND conname='proof_deletion_outbox_status_check'"
      );
      assert.equal(freshConstraint.rowCount, 1);
      assert.match(freshConstraint.rows[0].definition, /cancelled/,
        "fresh outbox schema must permit cancellation of a stale deletion job");
    } finally {
      await freshPool.end();
      await rootPool.query('DROP SCHEMA IF EXISTS "' + freshSchema + '" CASCADE');
    }

    await ensureProofDeletionOutboxSchema(legacyPool);
    await ensureProofRetentionSchema(legacyPool);
    const columns = await legacyPool.query(
      "SELECT column_name FROM information_schema.columns WHERE table_schema=$1 AND table_name='proof_deletion_outbox'",
      [schema]
    );
    const names = new Set(columns.rows.map(row => row.column_name));
    for (const name of ["status","available_at","locked_until","lease_token","updated_at","completed_at"]) {
      assert.ok(names.has(name), "legacy outbox migration must add " + name);
    }
    const row = await legacyPool.query(
      "SELECT status,attempts,available_at,source_record_id,storage_ref FROM proof_deletion_outbox"
    );
    assert.equal(row.rowCount, 1);
    assert.equal(row.rows[0].status, "pending");
    assert.equal(row.rows[0].attempts, 3);
    assert.equal(Number(row.rows[0].source_record_id), 404);
    assert.equal(row.rows[0].storage_ref, "legacy-proof-reference");
    assert.ok(Math.abs(new Date(row.rows[0].available_at).getTime() - scheduledAt.getTime()) < 1000,
      "legacy next_attempt_at must be preserved as available_at");

    // A retry scheduled by the new worker must survive the next application startup.
    const retryAt = new Date(Date.now() + 5 * 60 * 1000);
    await legacyPool.query(
      "UPDATE proof_deletion_outbox SET available_at=$1 WHERE source_record_id=404",
      [retryAt]
    );
    await ensureProofDeletionOutboxSchema(legacyPool);
    const afterRestart = await legacyPool.query(
      "SELECT available_at,legacy_schedule_migrated FROM proof_deletion_outbox WHERE source_record_id=404"
    );
    assert.ok(Math.abs(new Date(afterRestart.rows[0].available_at).getTime() - retryAt.getTime()) < 1000,
      "rerunning the startup migration must not overwrite a worker's newer retry schedule");
    assert.equal(afterRestart.rows[0].legacy_schedule_migrated, true);

    const statusConstraint = await legacyPool.query(
      "SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid='proof_deletion_outbox'::regclass AND conname='proof_deletion_outbox_status_check'"
    );
    assert.match(statusConstraint.rows[0].definition, /cancelled/,
      "retention migration must permit cancellation of a stale deletion job");
    const retentionColumns = await legacyPool.query(
      "SELECT table_name,column_name FROM information_schema.columns WHERE table_schema=$1 AND column_name='proof_retention_at'",
      [schema]
    );
    assert.deepEqual(new Set(retentionColumns.rows.map(row => row.table_name)), new Set(["orders","wallet_deposits"]));
  } finally {
    await legacyPool?.end().catch(() => {});
    await rootPool.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE').catch(() => {});
    await rootPool.end();
  }
});


test("transient proof deletion failure is retried when due and completes exactly once", {
  skip: !process.env.DATABASE_URL && "DATABASE_URL is required for outbox PostgreSQL integration tests",
  timeout: 30000
}, async () => {
  const connectionString = process.env.DATABASE_URL;
  assert.ok(connectionString, "DATABASE_URL is required for outbox PostgreSQL integration test");
  const pool = new Pool({ connectionString, max: 2 });
  const reference = "s3:v1:proofs/v1/" + crypto.randomBytes(24).toString("hex") + ".webp";
  try {
    await ensureProofDeletionOutboxSchema(pool);
    await pool.query(
      "INSERT INTO proof_deletion_outbox(source_table,source_record_id,storage_ref) VALUES('wallet_deposits',-1,$1)",
      [reference]
    );
    let calls = 0;
    const transient = await processProofDeletionBatch({
      pool,
      storage: { async deleteReference() {
        calls += 1;
        const error = new Error("transient provider timeout");
        error.code = "ETIMEDOUT";
        throw error;
      } },
      batchSize: 1,
      maxAttempts: 3,
      baseBackoffSeconds: 60,
      maxBackoffSeconds: 60
    });
    assert.deepEqual(transient, { claimed: 1, completed: 0, cancelled: 0, retried: 1, dead: 0 });
    assert.equal(calls, 1);
    const scheduled = await pool.query(
      "SELECT status,attempts,available_at,locked_until,last_error_code FROM proof_deletion_outbox WHERE storage_ref=$1",
      [reference]
    );
    assert.equal(scheduled.rows[0].status, "pending");
    assert.equal(Number(scheduled.rows[0].attempts), 1);
    assert.ok(new Date(scheduled.rows[0].available_at).getTime() > Date.now(),
      "transient failure must schedule a future retry");
    assert.equal(scheduled.rows[0].locked_until, null);
    assert.equal(scheduled.rows[0].last_error_code, "ETIMEDOUT");

    // Make the retry due deterministically without sleeping for the backoff.
    await pool.query(
      "UPDATE proof_deletion_outbox SET available_at=NOW()-INTERVAL '1 second' WHERE storage_ref=$1",
      [reference]
    );
    const retried = await processProofDeletionBatch({
      pool,
      storage: { async deleteReference(ref) {
        assert.equal(ref, reference);
        calls += 1;
      } },
      batchSize: 1,
      maxAttempts: 3,
      baseBackoffSeconds: 60,
      maxBackoffSeconds: 60
    });
    assert.deepEqual(retried, { claimed: 1, completed: 1, cancelled: 0, retried: 0, dead: 0 });
    assert.equal(calls, 2);
    const completed = await pool.query(
      "SELECT status,attempts,locked_until,completed_at,last_error_code FROM proof_deletion_outbox WHERE storage_ref=$1",
      [reference]
    );
    assert.equal(completed.rows[0].status, "completed");
    assert.equal(Number(completed.rows[0].attempts), 2);
    assert.equal(completed.rows[0].locked_until, null);
    assert.ok(completed.rows[0].completed_at);
    assert.equal(completed.rows[0].last_error_code, null);

    const duplicate = await processProofDeletionBatch({
      pool,
      storage: { async deleteReference() { calls += 1; } },
      batchSize: 1
    });
    assert.deepEqual(duplicate, { claimed: 0, completed: 0, cancelled: 0, retried: 0, dead: 0 });
    assert.equal(calls, 2, "a completed deletion must never be dispatched again");
  } finally {
    await pool.query("DELETE FROM proof_deletion_outbox WHERE storage_ref=$1", [reference]).catch(() => {});
    await pool.end();
  }
});


test("worker uses PostgreSQL time for final retention eligibility even when the Node host clock is ahead", {
  skip: !process.env.DATABASE_URL && "DATABASE_URL is required for outbox PostgreSQL integration tests",
  timeout: 30000
}, async () => {
  const connectionString = process.env.DATABASE_URL;
  assert.ok(connectionString, "DATABASE_URL is required for outbox PostgreSQL integration test");
  const pool = new Pool({ connectionString, max: 2 });
  const suffix = crypto.randomBytes(12).toString("hex");
  const reference = "s3:v1:proofs/v1/" + crypto.randomBytes(24).toString("hex") + ".jpg";
  let customerId = null;
  let depositId = null;
  const realDateNow = Date.now;
  try {
    const baseSchema = fs.readFileSync(path.join(__dirname, "../migrations/0001_base_schema.sql"), "utf8");
    await pool.query(baseSchema);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS wallet_deposits (
        id SERIAL PRIMARY KEY,
        customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
        amount BIGINT NOT NULL,
        payment_method TEXT NOT NULL,
        proof_file TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'Pending',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        reviewed_at TIMESTAMPTZ
      )
    `);
    await ensureProofDeletionOutboxSchema(pool);
    await ensureProofRetentionSchema(pool);
    const customer = await pool.query(
      `INSERT INTO customers(username,email,password_hash,referral_code)
       VALUES($1,$2,'test-hash',$3) RETURNING id`,
      ["cs-" + suffix.slice(0, 20), "clock-skew-" + suffix + "@example.invalid", "CLK" + suffix.toUpperCase()]
    );
    customerId = customer.rows[0].id;
    const deposit = await pool.query(
      `INSERT INTO wallet_deposits(customer_id,amount,payment_method,proof_file,status,reviewed_at)
       VALUES($1,5000,'KBZPay',$2,'Rejected',NOW()) RETURNING id`,
      [customerId, reference]
    );
    depositId = deposit.rows[0].id;
    await pool.query(
      "UPDATE wallet_deposits SET proof_retention_at=NOW()-INTERVAL '16 days' WHERE id=$1",
      [depositId]
    );
    assert.equal(await enqueueExpiredProofDeletions(pool), 1);

    // Simulate a status/proof lifecycle change resetting the retention clock
    // after a job was queued but before its worker claims it.
    await pool.query(
      "UPDATE wallet_deposits SET proof_retention_at=NOW() WHERE id=$1",
      [depositId]
    );
    Date.now = () => realDateNow() + 45 * 24 * 60 * 60 * 1000;
    const deleted = [];
    const result = await processProofDeletionBatch({
      pool,
      storage: { async deleteReference(ref) { deleted.push(ref); } },
      batchSize: 5
    });
    assert.deepEqual(result, { claimed: 1, completed: 0, cancelled: 1, retried: 0, dead: 0 });
    assert.deepEqual(deleted, []);
    const state = await pool.query(
      "SELECT status FROM proof_deletion_outbox WHERE storage_ref=$1",
      [reference]
    );
    assert.equal(state.rows[0].status, "cancelled");
  } finally {
    Date.now = realDateNow;
    await pool.query("DELETE FROM proof_deletion_outbox WHERE storage_ref=$1", [reference]).catch(() => {});
    if (depositId) await pool.query("DELETE FROM wallet_deposits WHERE id=$1", [depositId]).catch(() => {});
    if (customerId) await pool.query("DELETE FROM customers WHERE id=$1", [customerId]).catch(() => {});
    await pool.end();
  }
});


test("a worker whose lease was replaced cannot mark another worker's deletion complete", {
  skip: !process.env.DATABASE_URL && "DATABASE_URL is required for outbox PostgreSQL integration tests",
  timeout: 30000
}, async () => {
  const connectionString = process.env.DATABASE_URL;
  assert.ok(connectionString, "DATABASE_URL is required for outbox PostgreSQL integration test");
  const pool = new Pool({ connectionString, max: 2 });
  const reference = "s3:v1:proofs/v1/" + crypto.randomBytes(24).toString("hex") + ".jpg";
  try {
    await ensureProofDeletionOutboxSchema(pool);
    await pool.query(
      "INSERT INTO proof_deletion_outbox(source_table,source_record_id,storage_ref) VALUES('wallet_deposits',-1,$1)",
      [reference]
    );
    let deleteCalls = 0;
    const result = await processProofDeletionBatch({
      pool,
      storage: {
        async deleteReference(ref) {
          assert.equal(ref, reference);
          deleteCalls += 1;
          // Simulate lease expiry and a second worker claiming the same row
          // while the first worker is waiting on the external object store.
          await pool.query(
            "UPDATE proof_deletion_outbox SET lease_token='replacement-worker',locked_until=NOW()+INTERVAL '10 minutes' WHERE storage_ref=$1",
            [reference]
          );
        }
      },
      batchSize: 1
    });
    assert.deepEqual(result, { claimed: 1, completed: 0, cancelled: 0, retried: 0, dead: 0 });
    assert.equal(deleteCalls, 1);
    const state = await pool.query(
      "SELECT status,lease_token,locked_until,completed_at FROM proof_deletion_outbox WHERE storage_ref=$1",
      [reference]
    );
    assert.equal(state.rows[0].status, "processing");
    assert.equal(state.rows[0].lease_token, "replacement-worker");
    assert.ok(state.rows[0].locked_until);
    assert.equal(state.rows[0].completed_at, null);
  } finally {
    await pool.query("DELETE FROM proof_deletion_outbox WHERE storage_ref=$1", [reference]).catch(() => {});
    await pool.end();
  }
});

test("a worker that loses its lease cannot overwrite the replacement worker after a delete error", {
  skip: !process.env.DATABASE_URL && "DATABASE_URL is required for outbox PostgreSQL integration tests",
  timeout: 30000
}, async () => {
  const connectionString = process.env.DATABASE_URL;
  assert.ok(connectionString, "DATABASE_URL is required for outbox PostgreSQL integration test");
  const pool = new Pool({ connectionString, max: 2 });
  const reference = "s3:v1:proofs/v1/" + crypto.randomBytes(24).toString("hex") + ".png";
  try {
    await ensureProofDeletionOutboxSchema(pool);
    await pool.query(
      "INSERT INTO proof_deletion_outbox(source_table,source_record_id,storage_ref) VALUES('wallet_deposits',-1,$1)",
      [reference]
    );
    const result = await processProofDeletionBatch({
      pool,
      storage: {
        async deleteReference(ref) {
          assert.equal(ref, reference);
          await pool.query(
            "UPDATE proof_deletion_outbox SET lease_token='replacement-worker',locked_until=NOW()+INTERVAL '10 minutes' WHERE storage_ref=$1",
            [reference]
          );
          const error = new Error("synthetic provider timeout");
          error.code = "ETIMEDOUT";
          throw error;
        }
      },
      batchSize: 1
    });
    assert.deepEqual(result, { claimed: 1, completed: 0, cancelled: 0, retried: 0, dead: 0 });
    const state = await pool.query(
      "SELECT status,attempts,lease_token,locked_until,last_error_code,completed_at FROM proof_deletion_outbox WHERE storage_ref=$1",
      [reference]
    );
    assert.equal(state.rows[0].status, "processing");
    assert.equal(Number(state.rows[0].attempts), 1);
    assert.equal(state.rows[0].lease_token, "replacement-worker");
    assert.ok(state.rows[0].locked_until);
    assert.equal(state.rows[0].last_error_code, null);
    assert.equal(state.rows[0].completed_at, null);
  } finally {
    await pool.query("DELETE FROM proof_deletion_outbox WHERE storage_ref=$1", [reference]).catch(() => {});
    await pool.end();
  }
});
