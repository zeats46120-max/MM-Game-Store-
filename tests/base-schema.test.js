const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const {Pool}=require("pg");

test("base schema migration creates required tables and legacy catalog safely",async()=>{
  const connectionString=process.env.DATABASE_URL;
  assert.ok(connectionString,"DATABASE_URL is required for schema integration test");
  const pool=new Pool({connectionString,max:1});
  const sql=fs.readFileSync(path.join(__dirname,"..","migrations","0001_base_schema.sql"),"utf8");
  const client=await pool.connect();
  try{
    await client.query("BEGIN");
    await client.query(sql);
    const tables=await client.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema=current_schema() AND table_name=ANY($1::text[])",
      [["customers","games","packages","orders"]]
    );
    assert.deepEqual(new Set(tables.rows.map(row=>row.table_name)),new Set(["customers","games","packages","orders"]));
    const columns=await client.query(
      "SELECT table_name,column_name FROM information_schema.columns WHERE table_schema=current_schema() AND (table_name,column_name) IN (('customers','referred_by_customer_id'),('games','active'),('packages','price'),('orders','customer_id'),('orders','proof_file'))"
    );
    assert.equal(columns.rowCount,5);
    const catalog=await client.query("SELECT COUNT(*)::int AS count FROM games");
    assert.ok(catalog.rows[0].count>=7);
    const packageCount=await client.query("SELECT COUNT(*)::int AS count FROM packages");
    assert.ok(packageCount.rows[0].count>=9);
    await client.query(sql);
    const repeat=await client.query("SELECT COUNT(*)::int AS count FROM games");
    assert.equal(repeat.rows[0].count,catalog.rows[0].count);
  }finally{
    await client.query("ROLLBACK").catch(()=>{});
    client.release();
    await pool.end();
  }
});
