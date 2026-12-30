"use strict";

const assert = require("node:assert/strict");
const { Pool } = require("pg");
const {
  assertSupplierAttemptHistorySafe,
  assertWalletWithdrawalColumnsSafe
} = require("./legacy-schema-preflight");

async function main() {
  const connectionString = process.env.LEGACY_PREFLIGHT_TEST_DATABASE_URL;
  if (!connectionString) throw new Error("LEGACY_PREFLIGHT_TEST_DATABASE_URL is required");
  const url = new URL(connectionString);
  if (!["127.0.0.1", "::1", "localhost"].includes(url.hostname) ||
      decodeURIComponent(url.pathname.slice(1)) !== "customer_order_legacy_preflight_test") {
    throw new Error("Refusing non-loopback or unexpected database for legacy preflight tests");
  }
  const pool = new Pool({ connectionString, max: 1, connectionTimeoutMillis: 5000 });
  let passed = 0;
  async function check(name, fn) {
    await fn();
    passed += 1;
    process.stdout.write("PASS " + name + "\n");
  }
  async function resetSupplier(sql, rows = []) {
    await pool.query("DROP TABLE IF EXISTS public.supplier_orders");
    await pool.query(sql);
    const result = await pool.query(
      "SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='supplier_orders'"
    );
    const present = new Set(result.rows.map(row => row.column_name));
    const allColumns = ["id","order_id","provider_id","idempotency_key","status","created_at","attempt_number","attempts","error_message"];
    const columns = allColumns.filter(column => present.has(column));
    for (const row of rows) {
      const values = row.filter((value, index) => present.has(allColumns[index]));
      const placeholders = values.map((_, index) => "$" + (index + 1)).join(",");
      await pool.query(
        "INSERT INTO public.supplier_orders(" + columns.join(",") + ") VALUES(" + placeholders + ")",
        values
      );
    }
  }
  try {
    await pool.query("SELECT 1");

    await check("supplier duplicate history without attempt_number fails before mutation", async () => {
      await resetSupplier(
        "CREATE TABLE public.supplier_orders(id integer PRIMARY KEY, order_id integer NOT NULL, provider_id integer NOT NULL, idempotency_key text NOT NULL, status text NOT NULL, created_at timestamptz, attempts integer, error_message text)",
        [
          [1,77,1,"synthetic-a","Failed","2026-01-01T00:00:00Z",null,1,"first"],
          [2,77,2,"synthetic-b","Completed","2026-01-01T00:00:00Z",null,3,"second"]
        ]
      );
      await assert.rejects(assertSupplierAttemptHistorySafe(pool), /duplicate \(order_id\) groups/);
      const state = await pool.query("SELECT id,order_id,provider_id,idempotency_key,status,created_at,attempts,error_message FROM public.supplier_orders ORDER BY id");
      assert.equal(state.rowCount, 2);
      assert.equal(state.rows[0].status, "Failed");
      assert.equal(state.rows[1].status, "Completed");
      assert.equal(state.rows[0].created_at.getTime(), state.rows[1].created_at.getTime(),
        "tied historical timestamps must not be used to infer attempt chronology");
    });

    await check("supplier unique-order history with mixed metadata passes unchanged", async () => {
      await resetSupplier(
        "CREATE TABLE public.supplier_orders(id integer PRIMARY KEY, order_id integer NOT NULL, provider_id integer NOT NULL, idempotency_key text NOT NULL, status text NOT NULL, created_at timestamptz, attempts integer, error_message text)",
        [
          [1,77,1,"synthetic-a","Failed",null,null,1,"timeout"],
          [2,88,2,"synthetic-b","Completed","2026-01-02T00:00:00Z",null,2,null]
        ]
      );
      const before = await pool.query("SELECT * FROM public.supplier_orders ORDER BY id");
      await assertSupplierAttemptHistorySafe(pool);
      const after = await pool.query("SELECT * FROM public.supplier_orders ORDER BY id");
      assert.deepEqual(after.rows, before.rows);
    });

    await check("supplier duplicate attempt pairs fail while distinct attempts pass", async () => {
      await pool.query("DROP TABLE IF EXISTS public.supplier_orders");
      await pool.query("CREATE TABLE public.supplier_orders(id integer PRIMARY KEY, order_id integer NOT NULL, attempt_number integer NOT NULL)");
      await pool.query("INSERT INTO public.supplier_orders VALUES (1,77,1), (2,77,1)");
      await assert.rejects(assertSupplierAttemptHistorySafe(pool), /duplicate \(order_id, attempt_number\) groups/);
      await pool.query("UPDATE public.supplier_orders SET attempt_number=2 WHERE id=2");
      await assertWalletWithdrawalColumnsSafe(pool);
      await assertSupplierAttemptHistorySafe(pool);
    });

    await check("supplier NULL and non-positive attempt numbers fail without mutation", async () => {
      await pool.query("DROP TABLE IF EXISTS public.supplier_orders");
      await pool.query("CREATE TABLE public.supplier_orders(id integer PRIMARY KEY, order_id integer NOT NULL, attempt_number integer)");
      await pool.query("INSERT INTO public.supplier_orders VALUES (1,77,0), (2,88,NULL)");
      const before = await pool.query("SELECT id,order_id,attempt_number FROM public.supplier_orders ORDER BY id");
      await assert.rejects(assertSupplierAttemptHistorySafe(pool), /NULL or non-positive attempt_number/);
      const after = await pool.query("SELECT id,order_id,attempt_number FROM public.supplier_orders ORDER BY id");
      assert.deepEqual(after.rows, before.rows);
    });

    await check("wallet legacy-only and destination-only column layouts pass", async () => {
      await pool.query("DROP TABLE IF EXISTS public.wallet_withdrawals");
      await pool.query("CREATE TABLE public.wallet_withdrawals(id integer PRIMARY KEY, amount bigint, held_amount bigint, phone_number text)");
      await assertWalletWithdrawalColumnsSafe(pool);
      await pool.query("DROP TABLE public.wallet_withdrawals");
      await pool.query("CREATE TABLE public.wallet_withdrawals(id integer PRIMARY KEY, payout_amount bigint, total_debit bigint, account_number text)");
      await assertWalletWithdrawalColumnsSafe(pool);
    });

    const scenarios = [
      { name: "both identical", oldValue: "100", newValue: "100" },
      { name: "both divergent", oldValue: "100", newValue: "101" },
      { name: "legacy populated and destination NULL", oldValue: "100", newValue: null },
      { name: "legacy NULL and destination populated", oldValue: null, newValue: "100" },
      { name: "both NULL", oldValue: null, newValue: null },
      { name: "mixed rows", rows: [["100","100"],["200","250"]] }
    ];
    const pairs = [
      { oldName: "amount", newName: "payout_amount", type: "bigint" },
      { oldName: "held_amount", newName: "total_debit", type: "bigint" },
      { oldName: "phone_number", newName: "account_number", type: "text" }
    ];
    for (const pair of pairs) {
      for (const scenario of scenarios) {
        await check("wallet " + pair.oldName + "/" + pair.newName + " " + scenario.name + " fails closed unchanged", async () => {
          await pool.query("DROP TABLE IF EXISTS public.wallet_withdrawals");
          await pool.query(
            "CREATE TABLE public.wallet_withdrawals(id integer PRIMARY KEY," +
            pair.oldName + " " + pair.type + "," + pair.newName + " " + pair.type + ")"
          );
          const rows = scenario.rows || [[scenario.oldValue, scenario.newValue]];
          for (let i = 0; i < rows.length; i++) {
            await pool.query(
              "INSERT INTO public.wallet_withdrawals(id," + pair.oldName + "," + pair.newName + ") VALUES($1,$2,$3)",
              [i + 1, rows[i][0], rows[i][1]]
            );
          }
          const before = await pool.query(
            "SELECT id," + pair.oldName + "," + pair.newName + " FROM public.wallet_withdrawals ORDER BY id"
          );
          await assert.rejects(assertWalletWithdrawalColumnsSafe(pool), /both legacy and destination columns exist/);
          const after = await pool.query(
            "SELECT id," + pair.oldName + "," + pair.newName + " FROM public.wallet_withdrawals ORDER BY id"
          );
          assert.deepEqual(after.rows, before.rows);
        });
      }
    }

    process.stdout.write("Legacy schema preflight PostgreSQL tests: " + passed + "/" + passed + " PASS\n");
  } finally {
    await pool.query("DROP TABLE IF EXISTS public.supplier_orders").catch(() => {});
    await pool.query("DROP TABLE IF EXISTS public.wallet_withdrawals").catch(() => {});
    await pool.end();
  }
}

main().catch(error => {
  process.stderr.write("Legacy schema preflight PostgreSQL tests FAILED: " + (error.stack || error.message) + "\n");
  process.exitCode = 1;
});
