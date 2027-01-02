"use strict";
const {targetSupplierUsd}=require("../suppliers/price-target");
const aliases={"Mobile Legends":"Mobile Legends: Bang Bang","Honkai: Star Rail":"Honkai Star Rail","Goddess of Victory: Nikke":"GOV: Nikke"};
async function link(db,items,products){
 if(process.env.MMGS_PREVIEW!=="staging" || process.env.RENDER_SERVICE_ID!=="srv-dcsclgajnfac73bb0rdg" || !items.length)throw Error("stage only");
 await db.query("BEGIN");
 try{
  await db.query("SET LOCAL search_path=public");
  await db.query("SET LOCAL lock_timeout='3s'");
  await db.query("LOCK TABLE public.mmgs_packetup_staging_20270102 IN EXCLUSIVE MODE");
  const provider=await db.query("SELECT id FROM supplier_providers WHERE code='PACKETUP' AND NOT enabled FOR UPDATE");
  if(provider.rowCount!==1)throw Error("disabled provider required");
  const id=provider.rows[0].id;
  const prev=await db.query(`SELECT s.*,p.price_source,p.price_usd,c.cost FROM mmgs_packetup_staging_20270102 s
    JOIN packages p ON p.id=s.package_id JOIN supplier_package_mappings m ON m.provider_id=$1 AND m.package_id=p.id AND m.supplier_package_code=s.sku
    JOIN supplier_catalog_packages c ON c.id=m.supplier_catalog_package_id AND c.provider_id=$1 AND c.supplier_package_code=s.sku WHERE p.active=0 AND NOT m.active FOR UPDATE OF p,c`,[id]);
  const old=new Map(prev.rows.map(r=>[r.sku,r]));
  const input=items.map(i=>{
   const x=products.get(i.sku),row=old.get(i.sku);
   if(!x?.available || x.product!==i.game || x.region!==i.region || x.denomination!==i.title ||
     (row && (row.region!==i.region || row.game!==i.game)))throw Error("SKU mismatch");
   const usd=row?targetSupplierUsd(row,row.cost,x.price):x.price;
   if(!usd)throw Error("price unavailable");
   return {sku:i.sku,game:i.game,name:aliases[i.game]||i.game,region:i.region,title:i.title+" — "+i.region,cost:x.price,usd,pid:row?.package_id};
  });
  await db.query(`CREATE TEMP TABLE stage_rows ON COMMIT DROP AS SELECT j.*,g.id gid FROM jsonb_to_recordset($1::jsonb)
   AS j(sku text,game text,name text,region text,title text,cost numeric,usd numeric,pid int) JOIN games g ON g.name=j.name`,[JSON.stringify(input)]);
  await db.query("ALTER TABLE stage_rows ADD PRIMARY KEY(sku)");
  await db.query(`INSERT INTO supplier_catalog_games(provider_id,supplier_game_code,name,active)
   SELECT DISTINCT $1::integer,game,game,false FROM stage_rows ON CONFLICT DO NOTHING`,[id]);
  await db.query(`INSERT INTO supplier_game_mappings(provider_id,game_id,supplier_game_code,supplier_catalog_game_id,active)
   SELECT DISTINCT $1::integer,r.gid,r.game,c.id,false FROM stage_rows r JOIN supplier_catalog_games c ON c.provider_id=$1 AND c.supplier_game_code=r.game ON CONFLICT DO NOTHING`,[id]);
  await db.query(`INSERT INTO supplier_catalog_packages(provider_id,supplier_game_id,name,supplier_package_code,cost,currency,active)
   SELECT $1::integer,g.supplier_catalog_game_id,r.title,r.sku,r.cost,'USD',false FROM stage_rows r JOIN supplier_game_mappings g ON g.game_id=r.gid AND g.provider_id=$1 AND g.supplier_game_code=r.game
   WHERE r.pid IS NULL`,[id]);
  await db.query(`UPDATE supplier_catalog_packages c SET cost=r.cost,name=r.title,updated_at=now() FROM stage_rows r
   WHERE c.provider_id=$1 AND c.supplier_package_code=r.sku AND r.pid IS NOT NULL AND (c.cost<>r.cost OR c.name<>r.title)`,[id]);
  await db.query("UPDATE stage_rows SET pid=nextval(pg_get_serial_sequence('packages','id')) WHERE pid IS NULL");
  await db.query(`INSERT INTO packages(id,game_id,title,price_usd,price,active,price_source)
   SELECT pid,gid,title,usd,round(usd*coalesce((select value::numeric from store_settings where key='usd_mmk_rate'),6000)*
    (1+coalesce((select value::numeric from store_settings where key='profit_margin_percent'),3.5)/100)/10)*10,0,'supplier_auto' FROM stage_rows
   ON CONFLICT(id) DO UPDATE SET price=excluded.price,price_usd=excluded.price_usd,title=excluded.title
   WHERE packages.active=0 AND EXISTS(SELECT 1 FROM mmgs_packetup_staging_20270102 s WHERE s.package_id=packages.id)`);
  await db.query(`INSERT INTO mmgs_packetup_staging_20270102(sku,package_id,game,region)
   SELECT sku,pid,game,region FROM stage_rows ON CONFLICT(sku) DO UPDATE SET seen_at=now()`);
  await db.query(`INSERT INTO supplier_package_mappings(provider_id,package_id,supplier_package_code,supplier_catalog_package_id,active)
   SELECT $1::integer,r.pid,r.sku,c.id,false FROM stage_rows r JOIN supplier_catalog_packages c ON c.provider_id=$1 AND c.supplier_package_code=r.sku ON CONFLICT DO NOTHING`,[id]);
  const check=await db.query(`SELECT r.sku,p.id,p.price,r.gid FROM stage_rows r JOIN packages p ON p.id=r.pid AND p.game_id=r.gid AND p.active=0 AND p.price_usd=r.usd
   JOIN supplier_game_mappings g ON g.game_id=p.game_id AND g.provider_id=$1 AND NOT g.active AND g.supplier_game_code=r.game
   JOIN supplier_package_mappings m ON m.package_id=r.pid AND m.provider_id=$1 AND m.supplier_package_code=r.sku AND NOT m.active
   JOIN supplier_catalog_packages c ON c.id=m.supplier_catalog_package_id AND c.supplier_game_id=g.supplier_catalog_game_id AND c.provider_id=$1 AND c.cost=r.cost AND c.currency='USD' AND NOT c.active`,[id]);
  if(check.rowCount!==items.length)throw Error("mapping count mismatch");
  const index=new Map(check.rows.map(x=>[x.sku,x]));
  for(const i of items){
   const row=index.get(i.sku);
   i.packageId=row.id;i.gameId=row.gid;i.mmk=row.price;
  }
  await db.query("COMMIT");
  console.log("MMGS verified links",check.rowCount);
 }catch(e){await db.query("ROLLBACK");throw e;}
}
module.exports={link};
