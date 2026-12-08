"use strict";

/**
 * Register the production wallet withdrawal HTTP routes.
 * Dependencies are injected so the exact same handlers can be exercised
 * against an isolated PostgreSQL database in integration tests.
 */
function registerWalletWithdrawalRoutes(app,{pool,customer,admin,customerLimiter}){
  // Customer withdrawal history
  app.get("/api/customer/wallet/withdrawals",customer,async(q,s)=>{
    try{
      const r=await pool.query(
        `SELECT id,payout_amount,fee_amount,total_debit,payment_method,account_name,account_number,status,created_at,reviewed_at
         FROM wallet_withdrawals WHERE customer_id=$1 ORDER BY id DESC`,
        [q.session.customerId]
      );
      s.json(r.rows);
    }catch(e){
      console.error(e);
      s.status(500).json({error:"Withdrawal history load failed"});
    }
  });
  
  // Customer requests a withdrawal. The full payout plus 5% fee is reserved immediately.
  app.post("/api/customer/wallet/withdrawals",customer,customerLimiter,async(q,s)=>{
    const payoutAmount=Number(q.body.amount);
    const paymentMethod=String(q.body.payment_method||"");
    const accountName=String(q.body.account_name||"").trim();
    const accountNumber=String(q.body.account_number||"").trim();
    const requestKey=String(q.body.request_key||"");
    if(!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestKey)){
      return s.status(400).json({error:"Withdrawal Request Key မမှန်ပါ။ Page ကို Refresh လုပ်ပြီး ပြန်ကြိုးစားပါ။"});
    }
    if(!Number.isSafeInteger(payoutAmount)||payoutAmount<1||payoutAmount>Number.MAX_SAFE_INTEGER){
      return s.status(400).json({error:"ထုတ်ယူမည့်ငွေပမာဏကို မှန်ကန်သော ကိန်းပြည့်ဖြင့် ထည့်ပါ။"});
    }
    if(!["KBZPay","WavePay"].includes(paymentMethod)){
      return s.status(400).json({error:"KBZPay သို့မဟုတ် WavePay ကို ရွေးချယ်ပါ။"});
    }
    if(accountName.length<2||accountName.length>100||accountNumber.length<3||accountNumber.length>30){
      return s.status(400).json({error:"လက်ခံမည့်အကောင့်အမည်နှင့် ဖုန်းနံပါတ်ကို မှန်ကန်စွာ ဖြည့်ပါ။"});
    }
    const feeAmount=Number((BigInt(payoutAmount)*5n+50n)/100n);
    const totalDebit=payoutAmount+feeAmount;
    if(!Number.isSafeInteger(feeAmount)||!Number.isSafeInteger(totalDebit)){
      return s.status(400).json({error:"ထုတ်ယူမည့်ပမာဏ အလွန်များနေပါသည်။"});
    }
    const client=await pool.connect();
    try{
      await client.query("BEGIN");
      await client.query(
        "INSERT INTO wallets(customer_id) VALUES($1) ON CONFLICT(customer_id) DO NOTHING",
        [q.session.customerId]
      );
      const wallet=await client.query(
        "SELECT balance FROM wallets WHERE customer_id=$1 FOR UPDATE",
        [q.session.customerId]
      );
      const balance=BigInt(String(wallet.rows[0].balance));
      const prior=await client.query(
        `SELECT id,payout_amount,fee_amount,total_debit,payment_method,account_name,account_number
         FROM wallet_withdrawals WHERE customer_id=$1 AND request_key=$2`,
        [q.session.customerId,requestKey]
      );
      if(prior.rowCount){
        const existing=prior.rows[0];
        const sameRequest=BigInt(String(existing.payout_amount))===BigInt(payoutAmount)&&
          existing.payment_method===paymentMethod&&
          existing.account_name===accountName&&existing.account_number===accountNumber;
        await client.query("ROLLBACK");
        if(!sameRequest)return s.status(409).json({error:"ဒီ Request Key ကို အခြား Withdrawal အတွက် အသုံးပြုပြီးပါပြီ။"});
        return s.json({
          ok:true,duplicate:true,withdrawalId:existing.id,
          payoutAmount:Number(existing.payout_amount),feeAmount:Number(existing.fee_amount),
          totalDebit:Number(existing.total_debit),balance:Number(balance)
        });
      }
      if(balance<BigInt(totalDebit)){
        await client.query("ROLLBACK");
        return s.status(400).json({
          code:"WALLET_INSUFFICIENT",
          error:"Wallet လက်ကျန်ငွေ မလုံလောက်ပါ။ ထုတ်ယူမည့်ငွေနှင့် 5% ဝန်ဆောင်ခ နှစ်ခုလုံးအတွက် လုံလောက်သောငွေ လိုအပ်ပါသည်။",
          payoutAmount,feeAmount,totalDebit,balance:Number(balance)
        });
      }
      await client.query(
        "UPDATE wallets SET balance=balance-$1,updated_at=NOW() WHERE customer_id=$2",
        [totalDebit,q.session.customerId]
      );
      const withdrawal=await client.query(
        `INSERT INTO wallet_withdrawals
         (customer_id,payout_amount,fee_amount,total_debit,payment_method,account_name,account_number,request_key)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
        [q.session.customerId,payoutAmount,feeAmount,totalDebit,paymentMethod,accountName,accountNumber,requestKey]
      );
      const id=withdrawal.rows[0].id;
      await client.query(
        `INSERT INTO wallet_transactions(customer_id,transaction_type,amount,reference_id,description)
         VALUES($1,'WITHDRAWAL_DEBIT',$2,$3,$4)`,
        [q.session.customerId,totalDebit,String(id),`Withdrawal #${id}: payout ${payoutAmount}, 5% fee ${feeAmount}`]
      );
      await client.query("COMMIT");
      s.json({ok:true,withdrawalId:id,payoutAmount,feeAmount,totalDebit,balance:Number(balance-BigInt(totalDebit))});
    }catch(e){
      try{await client.query("ROLLBACK");}catch(_){}
      console.error("Wallet withdrawal request failed:",e);
      s.status(500).json({error:"Withdrawal request တင်မရပါ။"});
    }finally{
      client.release();
    }
  });

  // Admin withdrawal queue
  app.get("/api/admin/wallet/withdrawals",admin,async(q,s)=>{
    try{
      const r=await pool.query(
        `SELECT w.id,w.customer_id,c.username,c.email,w.payout_amount,w.fee_amount,w.total_debit,
                w.payment_method,w.account_name,w.account_number,w.status,w.created_at,w.reviewed_at
         FROM wallet_withdrawals w
         JOIN customers c ON c.id=w.customer_id
         ORDER BY CASE WHEN w.status='Pending' THEN 0 ELSE 1 END,w.id DESC`
      );
      s.json(r.rows);
    }catch(e){
      console.error("Wallet withdrawals load failed:",e);
      s.status(500).json({error:"Wallet withdrawals load failed"});
    }
  });
  
  // Admin marks an externally paid withdrawal as completed, or refunds the full debit on rejection.
  app.patch("/api/admin/wallet/withdrawals/:id",admin,async(q,s)=>{
    const id=Number(q.params.id);
    const status=String(q.body.status||"");
    if(!Number.isSafeInteger(id)||id<1||!["Completed","Rejected"].includes(status)){
      return s.status(400).json({error:"Withdrawal အချက်အလက် မမှန်ပါ။"});
    }
    const client=await pool.connect();
    try{
      await client.query("BEGIN");
      const found=await client.query(
        "SELECT id,customer_id,payout_amount,fee_amount,total_debit,status FROM wallet_withdrawals WHERE id=$1 FOR UPDATE",
        [id]
      );
      if(!found.rowCount){
        await client.query("ROLLBACK");
        return s.status(404).json({error:"Withdrawal မတွေ့ပါ။"});
      }
      const w=found.rows[0];
      if(w.status!=="Pending"){
        await client.query("ROLLBACK");
        return s.status(409).json({error:"ဒီ Withdrawal ကို စစ်ဆေးပြီးသားဖြစ်ပါတယ်။"});
      }
      if(status==="Rejected"){
        await client.query(
          "INSERT INTO wallets(customer_id) VALUES($1) ON CONFLICT(customer_id) DO NOTHING",
          [w.customer_id]
        );
        const refunded=await client.query(
          "UPDATE wallets SET balance=balance+$1,updated_at=NOW() WHERE customer_id=$2 RETURNING balance",
          [w.total_debit,w.customer_id]
        );
        if(refunded.rowCount!==1){
          throw new Error("Withdrawal refund wallet update failed");
        }
        await client.query(
          `INSERT INTO wallet_transactions(customer_id,transaction_type,amount,reference_id,description)
           VALUES($1,'WITHDRAWAL_REFUND',$2,$3,$4)`,
          [w.customer_id,w.total_debit,String(id),`Withdrawal #${id} rejected; full payout and fee refunded`]
        );
      }else{
        await client.query(
          `INSERT INTO wallet_transactions(customer_id,transaction_type,amount,reference_id,description)
           VALUES($1,'WITHDRAWAL_PAYOUT',$2,$3,$4)`,
          [w.customer_id,w.payout_amount,String(id),`Withdrawal #${id} payout completed via ${w.payment_method}`]
        );
        if(BigInt(String(w.fee_amount))>0n){
          await client.query(
            `INSERT INTO wallet_transactions(customer_id,transaction_type,amount,reference_id,description)
             VALUES($1,'WITHDRAWAL_FEE',$2,$3,$4)`,
            [w.customer_id,w.fee_amount,String(id),`Withdrawal #${id} 5% service fee collected`]
          );
        }
      }
      await client.query(
        "UPDATE wallet_withdrawals SET status=$1,reviewed_at=NOW() WHERE id=$2",
        [status,id]
      );
      await client.query("COMMIT");
      s.json({ok:true,status});
    }catch(e){
      try{await client.query("ROLLBACK");}catch(_){}
      console.error("Withdrawal review failed:",e);
      s.status(500).json({error:"Withdrawal review failed"});
    }finally{
      client.release();
    }
  });
}

module.exports={registerWalletWithdrawalRoutes};
