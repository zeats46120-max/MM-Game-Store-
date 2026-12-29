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
  try {
    await pool.query("SELECT 1");

    await check("supplier duplicate history without attempt_number fails before mutation", async () => {
      await pool.query("DROP TABLE IF EXISTS public.supplier_orders");
      await pool.query("CREATE TABLE public.supplier_orders(id integer PRIMARY KEY, order_id integer NOT NULL, provider_id integer NOT NULL, idempotency_key text NOT NULL, status text NOT NULL)");
      await pool.query("INSERT INTO public.supplier_orders VALUES (1, 77, 1, 'synthetic-a', 'Failed'), (2, 77, 2, 'synthetic-b', 'Failed')");
      await assert.rejects(assertSupplierAttemptHistorySafe(pool), /2 duplicate \\(order_id\\) groups|1 duplicate \\(order_id\\) groups/);
      const state = await pool.query("SELECT COUNT(*)::int AS rows, COUNT(*) FILTER (WHERE id=1)::int AS first_row FROM public.supplier_orders");
      assert.equal(state.rows[0].rows, 2);
      assert.equal(state.rows[0].first_row, 1);
      const col = await pool.query("SELECT COUNT(*)::int AS n FROM information_schema.columns WHERE table_schema='public' AND table_name='supplier_orders' AND column_name='attempt_number'");
      assert.equal(col.rows[0].n, 0);
    });

    await check("supplier single-row history without attempt_number passes", async () => {
      await pool.query("DROP TABLE public.supplier_orders");
      await pool.query("CREATE TABLE public.supplier_orders(id integer PRIMARY KEY, order_id integer NOT NULL, provider_id integer NOT NULL, idempotency_key text NOT NULL, status text NOT NULL)");
      await pool.query("INSERT INTO public.supplier_orders VALUES (1, 77, 1, 'synthetic-a', 'Failed'), (2, 88, 2, 'synthetic-b', 'Failed')");
      await assertSupplierAttemptHistorySafe(pool);
      const state = await pool.query("SELECT COUNT(*)::int AS rows FROM public.supplier_orders");
      assert.equal(state.rows[0].rows, 2);
    });

    await check("supplier duplicate attempt pairs fail while distinct attempts pass", async () => {
      await pool.query("DROP TABLE public.supplier_orders");
      await pool.query("CREATE TABLE public.supplier_orders(id integer PRIMARY KEY, order_id integer NOT NULL, attempt_number integer NOT NULL)");
      await pool.query("INSERT INTO public.supplier_orders VALUES (1, 77, 1), (2, 77, 1)");
      await assert.rejects(assertSupplierAttemptHistorySafe(pool), /duplicate \\(order_id, attempt_number\\) groups/);
      await pool.query("UPDATE public.supplier_orders SET attempt_number=2 WHERE id=2");
      await assertWalletWithdrawalColumnsSafe(pool);
      await assertSupplierAttemptHistorySafe(pool);
    });

    await check("wallet legacy-only and destination-only column layouts pass", async () => {
      await pool.query("DROP TABLE IF EXISTS public.wallet_withdrawals");
      await pool.query("CREATE TABLE public.wallet_withdrawals(id integer PRIMARY KEY, amount bigint, held_amount bigint, phone_number text)");
      await assertWalletWithdrawalColumnsSafe(pool);
      await pool.query("DROP TABLE public.wallet_withdrawals");
      await pool.query("CREATE TABLE public.wallet_withdrawals(id integer PRIMARY KEY, payout_amount bigint, total_debit bigint, account_number text)");
      await assertWalletWithdrawalColumnsSafe(pool);
    });

    await check("wallet dual columns fail closed without changing equal or divergent values", async () => {
      await pool.query("DROP TABLE public.wallet_withdrawals");
      await pool.query("CREATE TABLE public.wallet_withdrawals(id integer PRIMARY KEY, amount bigint, payout_amount bigint, held_amount bigint, total_debit bigint, phone_number text, account_number text)");
      await pool.query("INSERT INTO public.wallet_withdrawals VALUES (1, 100, 100, 105, 105, '09-111', '09-111'), (2, 200, 250, 210, 260, '09-222', '09-333')");
      await assert.rejects(assertWalletWithdrawalColumnsSafe(pool), /both legacy and destination columns exist/);
      const state = await pool.query("SELECT amount, payout_amount, held_amount, total_debit, phone_number, account_number FROM public.wallet_withdrawals ORDER BY id");
      assert.deepEqual(state.rows, [
        {amount:"100",payout_amount:"100",held_amount:"105",total_debit:"105",phone_number:"09-111",account_number:"09-111"},
        {amount:"200",payout_amount:"250",held_amount:"210",total_debit:"260",phone_number:"09-222",account_number:"09-333"}
      ]);
    });

    process.stdout.write("Legacy schema preflight PostgreSQL tests: " + passed + "/5 PASS\n");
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
