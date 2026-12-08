"use strict";

const { calculateReferralRewards } = require("./referral-rewards");

/**
 * Register the production admin deposit-review route.
 * The same handler is used by the isolated PostgreSQL API tests.
 */
function registerWalletDepositRoutes(app,{pool,admin}){
  // Approve or reject a deposit exactly once
  app.patch("/api/admin/wallet/deposits/:id",admin,async(q,s)=>{
    const id=Number(q.params.id);
    const status=String(q.body.status||"");
    if(!Number.isSafeInteger(id)||id<1||!["Completed","Rejected"].includes(status)){
      return s.status(400).json({error:"Deposit အချက်အလက် မမှန်ပါ။"});
    }
  
    const client=await pool.connect();
    try{
      await client.query("BEGIN");
      const d=await client.query(
        "SELECT id,customer_id,amount,status FROM wallet_deposits WHERE id=$1 FOR UPDATE",
        [id]
      );
      if(!d.rowCount){
        await client.query("ROLLBACK");
        return s.status(404).json({error:"Deposit မတွေ့ပါ။"});
      }
      if(d.rows[0].status!=="Pending"){
        await client.query("ROLLBACK");
        return s.status(409).json({error:"ဒီ Deposit ကို စစ်ဆေးပြီးသားဖြစ်ပါတယ်။"});
      }
  
      if(status==="Completed"){
        await client.query(
          "INSERT INTO wallets(customer_id) VALUES($1) ON CONFLICT(customer_id) DO NOTHING",
          [d.rows[0].customer_id]
        );
        await client.query(
          "UPDATE wallets SET balance=balance+$1,updated_at=NOW() WHERE customer_id=$2",
          [d.rows[0].amount,d.rows[0].customer_id]
        );
        await client.query(
          `INSERT INTO wallet_transactions
           (customer_id,deposit_id,transaction_type,amount,reference_id,description)
           VALUES($1,$2,'DEPOSIT',$3,$4,$5)`,
          [d.rows[0].customer_id,id,d.rows[0].amount,String(id),"Admin completed wallet deposit"]
        );
  
        // Referral rewards are credited to up to four ancestors at the agreed rates.
        // The depositor and already visited ancestors are excluded to prevent cycles.
        const depositor=await client.query(
          "SELECT referred_by_customer_id FROM customers WHERE id=$1",
          [d.rows[0].customer_id]
        );
        const rewards=calculateReferralRewards(d.rows[0].amount);
        const visited=new Set([String(d.rows[0].customer_id)]);
        let ancestorId=depositor.rows[0]?.referred_by_customer_id||null;
  
        for(const reward of rewards){
          if(!ancestorId)break;
          const ancestorKey=String(ancestorId);
          if(visited.has(ancestorKey))break;
          visited.add(ancestorKey);
  
          if(reward.amount>0n){
            await client.query(
              "INSERT INTO wallets(customer_id) VALUES($1) ON CONFLICT(customer_id) DO NOTHING",
              [ancestorId]
            );
            await client.query(
              "UPDATE wallets SET balance=balance+$1,updated_at=NOW() WHERE customer_id=$2",
              [reward.amount.toString(),ancestorId]
            );
            await client.query(
              `INSERT INTO wallet_transactions
               (customer_id,transaction_type,amount,reference_id,description)
               VALUES($1,'REFERRAL_BONUS',$2,$3,$4)`,
              [
                ancestorId,
                reward.amount.toString(),
                `REFERRAL:${id}:L${reward.level}:${ancestorId}`,
                `Referral Bonus L${reward.level} ${reward.rate}% from deposit #${id}`
              ]
            );
          }
  
          const next=await client.query(
            "SELECT referred_by_customer_id FROM customers WHERE id=$1",
            [ancestorId]
          );
          ancestorId=next.rows[0]?.referred_by_customer_id||null;
        }
      }
  
      await client.query(
        "UPDATE wallet_deposits SET status=$1,reviewed_at=NOW() WHERE id=$2",
        [status,id]
      );
      await client.query("COMMIT");
      s.json({ok:true,status});
    }catch(e){
      try{await client.query("ROLLBACK");}catch(_){}
      console.error(e);
      s.status(500).json({error:"Deposit review failed"});
    }finally{
      client.release();
    }
  });
}

module.exports={registerWalletDepositRoutes};
