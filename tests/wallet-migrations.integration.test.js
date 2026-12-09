"use strict";

const test=require("node:test");
const assert=require("node:assert/strict");
const crypto=require("node:crypto");
const {Pool}=require("pg");
const {runWalletMigrations}=require("../wallet-migrations");

const databaseUrl=process.env.TEST_DATABASE_URL;

if(!databaseUrl){
  test("wallet migrations integration needs TEST_DATABASE_URL",{skip:true},()=>{});
}else{
  const schema="mmgs_wallet_migrations_"+crypto.randomBytes(6).toString("hex");
  let adminPool;
  let appPool;

  test.before(async()=>{
    adminPool=new Pool({connectionString:databaseUrl,max:2});
    await adminPool.query("CREATE SCHEMA "+schema);
    appPool=new Pool({
      connectionString:databaseUrl,
      options:"-c search_path="+schema,
      max:4
    });

    await appPool.query("CREATE TABLE customers(id INTEGER PRIMARY KEY,username TEXT NOT NULL)");
    await appPool.query("INSERT INTO customers(id,username) VALUES(1,'legacy-customer')");

    // Model the pre-feature schema, including an already-approved deposit and
    // the original transaction CHECK constraint.
    await appPool.query(`
      CREATE TABLE wallets(
        id SERIAL PRIMARY KEY,
        customer_id INTEGER NOT NULL UNIQUE REFERENCES customers(id) ON DELETE CASCADE,
        balance BIGINT NOT NULL DEFAULT 0 CHECK(balance>=0),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await appPool.query("INSERT INTO wallets(customer_id,balance) VALUES(1,15000)");
    await appPool.query(`
      CREATE TABLE wallet_deposits(
        id SERIAL PRIMARY KEY,
        customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
        amount BIGINT NOT NULL CHECK(amount BETWEEN 5000 AND 1000000),
        payment_method TEXT NOT NULL CHECK(payment_method IN ('KBZPay','WavePay')),
        proof_file TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'Pending' CHECK(status IN ('Pending','Approved','Rejected')),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        reviewed_at TIMESTAMPTZ,
        rejection_reason TEXT
      )
    `);
    await appPool.query(
      "INSERT INTO wallet_deposits(customer_id,amount,payment_method,proof_file,status) VALUES(1,10000,'KBZPay','legacy-proof.jpg','Approved')"
    );
    await appPool.query(`
      CREATE TABLE wallet_transactions(
        id SERIAL PRIMARY KEY,
        customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
        deposit_id INTEGER UNIQUE REFERENCES wallet_deposits(id),
        transaction_type TEXT NOT NULL CHECK(transaction_type IN ('DEPOSIT','PURCHASE','REFUND','ADJUSTMENT')),
        amount BIGINT NOT NULL CHECK(amount>0),
        reference_id TEXT,
        description TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await appPool.query(
      "INSERT INTO wallet_transactions(customer_id,deposit_id,transaction_type,amount,reference_id,description) VALUES(1,1,'DEPOSIT',10000,'1','legacy deposit credit')"
    );
  });

  test.after(async()=>{
    if(appPool)await appPool.end();
    if(adminPool){
      try{await adminPool.query("DROP SCHEMA IF EXISTS "+schema+" CASCADE");}
      finally{await adminPool.end();}
    }
  });

  test("wallet migrations are atomic, repeatable, and preserve legacy rows",async()=>{
    await runWalletMigrations(appPool);
    await runWalletMigrations(appPool);

    const deposit=await appPool.query(
      "SELECT id,amount,status,proof_file FROM wallet_deposits WHERE id=1"
    );
    assert.deepEqual(deposit.rows[0],{
      id:1,amount:"10000",status:"Approved",proof_file:"legacy-proof.jpg"
    });

    const wallet=await appPool.query("SELECT balance FROM wallets WHERE customer_id=1");
    assert.equal(wallet.rows[0].balance,"15000");

    const ledger=await appPool.query(
      "SELECT transaction_type,amount,description FROM wallet_transactions WHERE id=1"
    );
    assert.deepEqual(ledger.rows[0],{
      transaction_type:"DEPOSIT",amount:"10000",description:"legacy deposit credit"
    });

    await appPool.query(
      "INSERT INTO wallet_deposits(customer_id,amount,payment_method,proof_file,status) VALUES(1,5000,'WavePay','new-proof.jpg','Completed')"
    );
    await appPool.query(
      "INSERT INTO wallet_transactions(customer_id,transaction_type,amount) VALUES(1,'REFERRAL_BONUS',150)"
    );
    await appPool.query(
      "INSERT INTO wallet_transactions(customer_id,transaction_type,amount) VALUES(1,'WITHDRAWAL_DEBIT',10500)"
    );

    await appPool.query(
      "INSERT INTO wallet_withdrawals(customer_id,payout_amount,fee_amount,total_debit,payment_method,account_name,account_number,request_key) VALUES(1,10000,500,10500,'KBZPay','Legacy Customer','09123456789',$1)",
      [crypto.randomUUID()]
    );
    const settings=await appPool.query("SELECT payment_method FROM wallet_payment_settings ORDER BY payment_method");
    assert.deepEqual(settings.rows.map(row=>row.payment_method),["KBZPay","WavePay"]);

    const indexes=await appPool.query(
      "SELECT indexname FROM pg_indexes WHERE schemaname=$1 AND tablename='wallet_withdrawals'",
      [schema]
    );
    assert.ok(indexes.rows.some(row=>row.indexname==="wallet_withdrawals_customer_request_key_uidx"));
  });
}
