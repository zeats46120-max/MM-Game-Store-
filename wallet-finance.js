"use strict";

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

async function createWithdrawalRequest(pool,{customerId,amount,phoneNumber,accountName}) {
  const calculated=calculateWithdrawal(amount);
  const client=await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("INSERT INTO wallets(customer_id) VALUES($1) ON CONFLICT(customer_id) DO NOTHING",[customerId]);
    const wallet=await client.query("SELECT balance FROM wallets WHERE customer_id=$1 FOR UPDATE",[customerId]);
    if(!wallet.rowCount || BigInt(String(wallet.rows[0].balance))<BigInt(calculated.heldAmount)) {
      const error=new Error("INSUFFICIENT_BALANCE"); error.code="INSUFFICIENT_BALANCE"; throw error;
    }
    const updated=await client.query(
      "UPDATE wallets SET balance=balance-$1::bigint,updated_at=NOW() WHERE customer_id=$2 AND balance >= $1::bigint RETURNING balance",
      [calculated.heldAmount,customerId]
    );
    if(updated.rowCount!==1){const error=new Error("INSUFFICIENT_BALANCE");error.code="INSUFFICIENT_BALANCE";throw error;}
    const inserted=await client.query(
      `INSERT INTO wallet_withdrawals(customer_id,amount,fee_amount,held_amount,phone_number,account_name)
       VALUES($1,$2::bigint,$3::bigint,$4::bigint,$5,$6)
       RETURNING id,amount,fee_amount,held_amount,status,created_at`,
      [customerId,calculated.amount,calculated.feeAmount,calculated.heldAmount,phoneNumber,accountName]
    );
    const withdrawal=inserted.rows[0];
    await client.query(
      `INSERT INTO wallet_transactions(customer_id,transaction_type,amount,reference_id,description)
       VALUES($1,'WITHDRAWAL',$2::bigint,$3,$4)`,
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
    if(status==="Rejected"){
      await client.query("INSERT INTO wallets(customer_id) VALUES($1) ON CONFLICT(customer_id) DO NOTHING",[withdrawal.customer_id]);
      await client.query("UPDATE wallets SET balance=balance+$1::bigint,updated_at=NOW() WHERE customer_id=$2",[String(withdrawal.held_amount),withdrawal.customer_id]);
      await client.query(
        `INSERT INTO wallet_transactions(customer_id,transaction_type,amount,reference_id,description)
         VALUES($1,'WITHDRAWAL_REFUND',$2::bigint,$3,$4)`,
        [withdrawal.customer_id,String(withdrawal.held_amount),"WITHDRAWAL_REFUND:"+withdrawal.id,"Full refund for rejected withdrawal #"+withdrawal.id]
      );
    }
    const updated=await client.query(
      `UPDATE wallet_withdrawals SET status=$1,rejection_reason=$2,reviewed_by=$3,reviewed_at=NOW()
       WHERE id=$4 AND status='Pending' RETURNING id,status,amount,fee_amount,held_amount`,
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
    const inserted=await client.query(
      `INSERT INTO wallet_transactions(customer_id,transaction_type,amount,reference_id,description)
       VALUES($1,'REFERRAL_BONUS',$2::bigint,$3,$4)
       ON CONFLICT (reference_id) WHERE transaction_type='REFERRAL_BONUS' AND reference_id IS NOT NULL
       DO NOTHING
       RETURNING id`,
      [referrerId,reward.toString(),reference,"Referral Level "+level+" ("+([1,0.3,0.15,0.05][level-1])+"%) from deposit #"+depositId]
    );
    if(inserted.rowCount!==1)continue;
    await client.query("INSERT INTO wallets(customer_id) VALUES($1) ON CONFLICT(customer_id) DO NOTHING",[referrerId]);
    await client.query("UPDATE wallets SET balance=balance+$1::bigint,updated_at=NOW() WHERE customer_id=$2",[reward.toString(),referrerId]);
  }
}

async function ensureReferralReferenceUniqueIndex(db) {
  const duplicates=await db.query(
    `SELECT reference_id, COUNT(*)::int AS duplicate_count
     FROM wallet_transactions
     WHERE transaction_type = 'REFERRAL_BONUS' AND reference_id IS NOT NULL
     GROUP BY reference_id
     HAVING COUNT(*) > 1
     ORDER BY duplicate_count DESC, reference_id ASC
     LIMIT 5`
  );
  if(duplicates.rowCount>0) {
    const sample=duplicates.rows.map(r=>`${r.reference_id} (${r.duplicate_count}x)`).join(", ");
    const error=new Error(
      "Cannot create wallet_referral_reference_unique: pre-existing duplicate REFERRAL_BONUS reference_id values found " +
      `(${sample}). Inspect and reconcile duplicate REFERRAL_BONUS rows in wallet_transactions before retrying startup or migration.`
    );
    error.code="DUPLICATE_REFERRAL_REFERENCES";
    error.duplicates=duplicates.rows;
    throw error;
  }
  await db.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS wallet_referral_reference_unique
     ON wallet_transactions (reference_id)
     WHERE transaction_type = 'REFERRAL_BONUS' AND reference_id IS NOT NULL`
  );
  await db.query("DROP INDEX IF EXISTS wallet_transactions_type_ref_unique");
}

module.exports={
  REFERRAL_RATES_BPS,
  calculateWithdrawal,
  createWithdrawalRequest,
  reviewWithdrawal,
  creditReferralRewards,
  ensureReferralReferenceUniqueIndex
};
