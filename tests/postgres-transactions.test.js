"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { Pool } = require("pg");
const crypto = require("node:crypto");
const url = process.env.TEST_DATABASE_URL;

if (!url) {
  test("PostgreSQL tests need TEST_DATABASE_URL", { skip: true }, () => {});
} else {
  const schema = "mmgs_it_" + crypto.randomBytes(6).toString("hex");
  const pool = new Pool({ connectionString: url, max: 8 });
  const q = sql => pool.query(sql.replaceAll("@SCHEMA@", schema));

  test("PostgreSQL wallet transaction invariants", async t => {
    await pool.query("CREATE SCHEMA " + schema);
    await pool.query("CREATE TABLE " + schema + ".wallets(customer_id INTEGER PRIMARY KEY,balance BIGINT NOT NULL CHECK(balance>=0))");
    await pool.query("CREATE TABLE " + schema + ".withdrawals(id BIGSERIAL PRIMARY KEY,customer_id INTEGER NOT NULL,request_key UUID NOT NULL,payout BIGINT NOT NULL CHECK(payout>0),fee BIGINT NOT NULL CHECK(fee>=0),total BIGINT NOT NULL CHECK(total=payout+fee),status TEXT NOT NULL CHECK(status IN ('Pending','Completed','Rejected')),UNIQUE(customer_id,request_key))");
    await pool.query("CREATE TABLE " + schema + ".ledger(id BIGSERIAL PRIMARY KEY,customer_id INTEGER NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('WITHDRAWAL_DEBIT','WITHDRAWAL_PAYOUT','WITHDRAWAL_FEE','WITHDRAWAL_REFUND')),amount BIGINT NOT NULL CHECK(amount>0),reference_id TEXT NOT NULL)");
    await pool.query("INSERT INTO " + schema + ".wallets VALUES(1,20000),(2,10000)");

    await t.test("atomic debit and unique request key prevent duplicate withdrawal", async () => {
      const c = await pool.connect(); const key = crypto.randomUUID();
      try {
        await c.query("BEGIN");
        await c.query("SELECT balance FROM " + schema + ".wallets WHERE customer_id=1 FOR UPDATE");
        await c.query("UPDATE " + schema + ".wallets SET balance=balance-10500 WHERE customer_id=1");
        await c.query("INSERT INTO " + schema + ".withdrawals(customer_id,request_key,payout,fee,total,status) VALUES(1,$1,10000,500,10500,'Pending')", [key]);
        await c.query("INSERT INTO " + schema + ".ledger(customer_id,kind,amount,reference_id) VALUES(1,'WITHDRAWAL_DEBIT',10500,$1)", [key]);
        await c.query("COMMIT");
        await assert.rejects(pool.query("INSERT INTO " + schema + ".withdrawals(customer_id,request_key,payout,fee,total,status) VALUES(1,$1,10000,500,10500,'Pending')", [key]), e => e.code === "23505");
        const r = await q("SELECT balance FROM @SCHEMA@.wallets WHERE customer_id=1");
        assert.equal(r.rows[0].balance, "9500");
      } catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; }
      finally { c.release(); }
    });

    await t.test("row locks serialize concurrent wallet debits", async () => {
      const debit = async () => {
        const c = await pool.connect();
        try {
          await c.query("BEGIN");
          const r = await c.query("SELECT balance FROM " + schema + ".wallets WHERE customer_id=2 FOR UPDATE");
          if (BigInt(r.rows[0].balance) < 7000n) { await c.query("ROLLBACK"); return false; }
          await c.query("UPDATE " + schema + ".wallets SET balance=balance-7000 WHERE customer_id=2");
          await c.query("COMMIT"); return true;
        } catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; }
        finally { c.release(); }
      };
      const results = await Promise.all([debit(), debit()]);
      assert.equal(results.filter(Boolean).length, 1);
      const r = await q("SELECT balance FROM @SCHEMA@.wallets WHERE customer_id=2");
      assert.equal(r.rows[0].balance, "3000");
    });

    await t.test("reject refund restores the full debit", async () => {
      await q("UPDATE @SCHEMA@.wallets SET balance=balance+10500 WHERE customer_id=1");
      await q("INSERT INTO @SCHEMA@.ledger(customer_id,kind,amount,reference_id) VALUES(1,'WITHDRAWAL_REFUND',10500,'reject-1')");
      const [w,l] = await Promise.all([
        q("SELECT balance FROM @SCHEMA@.wallets WHERE customer_id=1"),
        q("SELECT amount FROM @SCHEMA@.ledger WHERE reference_id='reject-1'")
      ]);
      assert.equal(w.rows[0].balance, "20000");
      assert.equal(l.rows[0].amount, "10500");
    });

    await t.test("rollback cancels both balance and ledger writes", async () => {
      const c = await pool.connect();
      try {
        await c.query("BEGIN");
        await c.query("UPDATE " + schema + ".wallets SET balance=balance-1000 WHERE customer_id=1");
        await c.query("INSERT INTO " + schema + ".ledger(customer_id,kind,amount,reference_id) VALUES(1,'WITHDRAWAL_DEBIT',1000,'rollback-case')");
        await c.query("ROLLBACK");
        const [w,l] = await Promise.all([
          q("SELECT balance FROM @SCHEMA@.wallets WHERE customer_id=1"),
          q("SELECT COUNT(*)::int AS count FROM @SCHEMA@.ledger WHERE reference_id='rollback-case'")
        ]);
        assert.equal(w.rows[0].balance, "20000");
        assert.equal(l.rows[0].count, 0);
      } finally { c.release(); }
    });
  });

  test.after(async () => {
    try { await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE"); }
    finally { await pool.end(); }
  });
}
