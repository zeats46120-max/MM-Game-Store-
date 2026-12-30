"use strict";

const fs = require("node:fs");
const path = require("node:path");

const REFERRAL_RATES_BPS = Object.freeze([100, 30, 15, 5]);

function calculateWithdrawal(amountInput) {
  const raw=String(amountInput);
  if(!/^[1-9][0-9]{0,11}$/.test(raw)) {
    const error=new Error("INVALID_WITHDRAWAL_AMOUNT"); error.code="INVALID_WITHDRAWAL_AMOUNT"; throw error;
  }
  const amount=BigInt(raw);
  if(amount<5000n||amount>1000000n) {
    const error=new Error("WITHDRAWAL_AMOUNT_OUT_OF_RANGE"); error.code="WITHDRAWAL_AMOUNT_OUT_OF_RANGE"; throw error;
  }
  const fee=(amount*5n+99n)/100n;
  return {amount:amount.toString(),feeAmount:fee.toString(),heldAmount:(amount+fee).toString()};
}

async function createWithdrawalRequest(pool,{customerId,amount,paymentMethod,phoneNumber,accountName,requestKey}) {
  if(!["KBZPay","WavePay"].includes(paymentMethod)) { const error=new Error("INVALID_WITHDRAWAL_METHOD"); error.code="INVALID_WITHDRAWAL_METHOD"; throw error; }
  const key=requestKey==null||requestKey===""?null:String(requestKey).trim();
  if(key&&!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(key)) {
    const error=new Error("INVALID_IDEMPOTENCY_KEY"); error.code="INVALID_IDEMPOTENCY_KEY"; throw error;
  }
  const calculated=calculateWithdrawal(amount);
  const client=await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("INSERT INTO wallets(customer_id) VALUES($1) ON CONFLICT(customer_id) DO NOTHING",[customerId]);
    const wallet=await client.query("SELECT balance FROM wallets WHERE customer_id=$1 FOR UPDATE",[customerId]);
    if(!wallet.rowCount) {
      const error=new Error("INSUFFICIENT_BALANCE"); error.code="INSUFFICIENT_BALANCE"; throw error;
    }
    if(key) {
      const existing=await client.query(
        `SELECT id,payout_amount,fee_amount,total_debit,payment_method,account_number,account_name,status
         FROM wallet_withdrawals WHERE customer_id=$1 AND request_key=$2`,
        [customerId,key]
      );
      if(existing.rowCount) {
        const prior=existing.rows[0];
        if(String(prior.payout_amount)!==calculated.amount
          ||String(prior.fee_amount)!==calculated.feeAmount
          ||String(prior.total_debit)!==calculated.heldAmount
          ||prior.payment_method!==paymentMethod
          ||prior.account_number!==phoneNumber
          ||prior.account_name!==accountName) {
          const error=new Error("IDEMPOTENCY_KEY_REUSED"); error.code="IDEMPOTENCY_KEY_REUSED"; throw error;
        }
        await client.query("COMMIT");
        return {
          withdrawalId:prior.id,
          amount:String(prior.payout_amount),
          feeAmount:String(prior.fee_amount),
          heldAmount:String(prior.total_debit),
          balance:String(wallet.rows[0].balance),
          replayed:true
        };
      }
    }
    if(BigInt(String(wallet.rows[0].balance))<BigInt(calculated.heldAmount)) {
      const error=new Error("INSUFFICIENT_BALANCE"); error.code="INSUFFICIENT_BALANCE"; throw error;
    }
    const updated=await client.query(
      "UPDATE wallets SET balance=balance-$1::bigint,updated_at=NOW() WHERE customer_id=$2 AND balance >= $1::bigint RETURNING balance",
      [calculated.heldAmount,customerId]
    );
    if(updated.rowCount!==1){const error=new Error("INSUFFICIENT_BALANCE");error.code="INSUFFICIENT_BALANCE";throw error;}
    const inserted=await client.query(
      `INSERT INTO wallet_withdrawals(customer_id,payout_amount,fee_amount,total_debit,payment_method,account_number,account_name,request_key)
       VALUES($1,$2::bigint,$3::bigint,$4::bigint,$5,$6,$7,$8)
       RETURNING id,payout_amount AS amount,fee_amount,total_debit AS held_amount,payment_method,account_number AS phone_number,status,created_at`,
      [customerId,calculated.amount,calculated.feeAmount,calculated.heldAmount,paymentMethod,phoneNumber,accountName,key]
    );
    const withdrawal=inserted.rows[0];
    await client.query(
      `INSERT INTO wallet_transactions(customer_id,transaction_type,amount,reference_id,description)
       VALUES($1,'WITHDRAWAL_DEBIT',$2::bigint,$3,$4)`,
      [customerId,calculated.heldAmount,"WITHDRAWAL:"+withdrawal.id,"Withdrawal request #"+withdrawal.id+" (amount + 5% fee held)"]
    );
    await client.query("COMMIT");
    return {withdrawalId:withdrawal.id,amount:calculated.amount,feeAmount:calculated.feeAmount,heldAmount:calculated.heldAmount,balance:String(updated.rows[0].balance)};
  } catch(error) {
    await client.query("ROLLBACK").catch(()=>{});
    throw error;
  } finally { client.release(); }
}

async function reviewWithdrawal(pool,{withdrawalId,status,rejectionReason="",reviewedBy="admin"}) {
  if(!["Completed","Rejected"].includes(status)) {
    const error=new Error("INVALID_WITHDRAWAL_STATUS"); error.code="INVALID_WITHDRAWAL_STATUS"; throw error;
  }
  const client=await pool.connect();
  try {
    await client.query("BEGIN");
    const found=await client.query("SELECT * FROM wallet_withdrawals WHERE id=$1 FOR UPDATE",[withdrawalId]);
    if(!found.rowCount){const error=new Error("WITHDRAWAL_NOT_FOUND");error.code="WITHDRAWAL_NOT_FOUND";throw error;}
    const withdrawal=found.rows[0];
    if(withdrawal.status!=="Pending"){const error=new Error("WITHDRAWAL_ALREADY_REVIEWED");error.code="WITHDRAWAL_ALREADY_REVIEWED";throw error;}
    if(status==="Completed"&& !["KBZPay","WavePay"].includes(withdrawal.payment_method)){
      const error=new Error("WITHDRAWAL_PAYMENT_METHOD_UNKNOWN");
      error.code="WITHDRAWAL_PAYMENT_METHOD_UNKNOWN";
      throw error;
    }
    if(status==="Rejected"){
      await client.query("INSERT INTO wallets(customer_id) VALUES($1) ON CONFLICT(customer_id) DO NOTHING",[withdrawal.customer_id]);
      await client.query("UPDATE wallets SET balance=balance+$1::bigint,updated_at=NOW() WHERE customer_id=$2",[String(withdrawal.total_debit),withdrawal.customer_id]);
      await client.query(
        `INSERT INTO wallet_transactions(customer_id,transaction_type,amount,reference_id,description)
         VALUES($1,'WITHDRAWAL_REFUND',$2::bigint,$3,$4)`,
        [withdrawal.customer_id,String(withdrawal.total_debit),"WITHDRAWAL_REFUND:"+withdrawal.id,"Full refund for rejected withdrawal #"+withdrawal.id]
      );
    }
    const updated=await client.query(
      `UPDATE wallet_withdrawals SET status=$1,rejection_reason=$2,reviewed_by=$3,reviewed_at=NOW()
       WHERE id=$4 AND status='Pending' RETURNING id,status,payout_amount AS amount,fee_amount,total_debit AS held_amount`,
      [status,status==="Rejected"?rejectionReason:null,reviewedBy,withdrawalId]
    );
    if(updated.rowCount!==1){const error=new Error("WITHDRAWAL_ALREADY_REVIEWED");error.code="WITHDRAWAL_ALREADY_REVIEWED";throw error;}
    await client.query("COMMIT");
    return updated.rows[0];
  } catch(error) {
    await client.query("ROLLBACK").catch(()=>{});
    throw error;
  } finally { client.release(); }
}

async function ensureWalletTransactionReferenceSchema(pool) {
  if (!pool || typeof pool.connect !== "function") {
    throw new TypeError("A PostgreSQL pool is required");
  }
  const sql = fs.readFileSync(
    path.join(__dirname, "migrations", "0004_wallet_transaction_reference_unique.sql"),
    "utf8"
  );
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Bound startup DDL waits if another transaction holds the ledger index/table.
    await client.query("SET LOCAL lock_timeout='5s'");
    await client.query("SET LOCAL statement_timeout='120s'");
    await client.query("SELECT pg_advisory_xact_lock(74125, 4)");
    await client.query(sql);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}


async function ensureWalletTransactionTypeSchema(pool) {
  if (!pool || typeof pool.connect !== "function") {
    throw new TypeError("A PostgreSQL pool is required");
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout='5s'");
    await client.query("SET LOCAL statement_timeout='15s'");
    await client.query("SELECT pg_advisory_xact_lock(74125, 5)");
    await client.query(`
      DO $migration$
      DECLARE
        current_definition TEXT;
      BEGIN
        SELECT pg_get_constraintdef(oid)
        INTO current_definition
        FROM pg_constraint
        WHERE conrelid='wallet_transactions'::regclass
          AND conname='wallet_transactions_transaction_type_check';

        IF current_definition IS NULL
           OR position('REFERRAL_BONUS' IN current_definition)=0
           OR position('WITHDRAWAL_DEBIT' IN current_definition)=0
           OR position('WITHDRAWAL_PAYOUT' IN current_definition)=0
           OR position('WITHDRAWAL_FEE' IN current_definition)=0
           OR position('WITHDRAWAL_REFUND' IN current_definition)=0 THEN
          ALTER TABLE wallet_transactions
            DROP CONSTRAINT IF EXISTS wallet_transactions_transaction_type_check;
          ALTER TABLE wallet_transactions
            ADD CONSTRAINT wallet_transactions_transaction_type_check
            CHECK(transaction_type IN ('DEPOSIT','PURCHASE','REFUND','ADJUSTMENT','REFERRAL_BONUS','WITHDRAWAL','WITHDRAWAL_DEBIT','WITHDRAWAL_PAYOUT','WITHDRAWAL_FEE','WITHDRAWAL_REFUND'));
        END IF;
      END;
      $migration$;
    `);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function ensureWalletDepositStatusSchema(pool) {
  if (!pool || typeof pool.connect !== "function") {
    throw new TypeError("A PostgreSQL pool is required");
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout='5s'");
    await client.query("SET LOCAL statement_timeout='15s'");
    await client.query("SELECT pg_advisory_xact_lock(74125, 6)");
    await client.query(`
      DO $migration$
      DECLARE
        current_definition TEXT;
      BEGIN
        SELECT pg_get_constraintdef(oid)
        INTO current_definition
        FROM pg_constraint
        WHERE conrelid='wallet_deposits'::regclass
          AND conname='wallet_deposits_status_check';

        IF current_definition IS NULL
           OR position('Pending' IN current_definition)=0
           OR position('Approved' IN current_definition)=0
           OR position('Completed' IN current_definition)=0
           OR position('Rejected' IN current_definition)=0 THEN
          ALTER TABLE wallet_deposits
            DROP CONSTRAINT IF EXISTS wallet_deposits_status_check;
          ALTER TABLE wallet_deposits
            ADD CONSTRAINT wallet_deposits_status_check
            CHECK(status IN ('Pending','Approved','Completed','Rejected'));
        END IF;
      END;
      $migration$;
    `);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function creditReferralRewards(client,{depositId,customerId,depositAmount}) {
  const chain=await client.query(
    `WITH RECURSIVE referral_chain(customer_id,level,path) AS (
       SELECT referred_by_customer_id,1,ARRAY[id,referred_by_customer_id]
       FROM customers WHERE id=$1 AND referred_by_customer_id IS NOT NULL
       UNION ALL
       SELECT c.referred_by_customer_id,rc.level+1,rc.path||c.referred_by_customer_id
       FROM referral_chain rc JOIN customers c ON c.id=rc.customer_id
       WHERE rc.level<4 AND c.referred_by_customer_id IS NOT NULL
         AND NOT c.referred_by_customer_id=ANY(rc.path)
     )
     SELECT customer_id,level FROM referral_chain ORDER BY level`,
    [customerId]
  );
  const amount=BigInt(String(depositAmount));
  for(const row of chain.rows) {
    const level=Number(row.level),referrerId=Number(row.customer_id),rate=REFERRAL_RATES_BPS[level-1];
    if(!rate||!Number.isSafeInteger(referrerId)||referrerId===Number(customerId))continue;
    const reward=(amount*BigInt(rate))/10000n;
    if(reward<=0n)continue;
    const reference="REFERRAL:"+depositId+":L"+level+":"+referrerId;
    const exists=await client.query("SELECT 1 FROM wallet_transactions WHERE reference_id=$1 LIMIT 1",[reference]);
    if(exists.rowCount)continue;
    await client.query("INSERT INTO wallets(customer_id) VALUES($1) ON CONFLICT(customer_id) DO NOTHING",[referrerId]);
    await client.query("UPDATE wallets SET balance=balance+$1::bigint,updated_at=NOW() WHERE customer_id=$2",[reward.toString(),referrerId]);
    await client.query(
      `INSERT INTO wallet_transactions(customer_id,transaction_type,amount,reference_id,description)
       VALUES($1,'REFERRAL_BONUS',$2::bigint,$3,$4)`,
      [referrerId,reward.toString(),reference,"Referral Level "+level+" ("+([1,0.3,0.15,0.05][level-1])+"%) from deposit #"+depositId]
    );
  }
}

module.exports={REFERRAL_RATES_BPS,calculateWithdrawal,createWithdrawalRequest,reviewWithdrawal,creditReferralRewards,ensureWalletTransactionReferenceSchema,ensureWalletTransactionTypeSchema,ensureWalletDepositStatusSchema};
