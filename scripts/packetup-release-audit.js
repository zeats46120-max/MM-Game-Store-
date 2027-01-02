"use strict";
// Query generator only: no connection, no mutation, no supplier calls.
const manifest=require("./packetup-curated-release.json");
const quote=s=>{if(typeof s!=="string"||/[\x00\r\n]/.test(s))throw new TypeError("invalid manifest string");return "'"+s.replaceAll("'","''")+"'";};
function buildAuditQueries(selection=manifest){
  const seen=new Set();
  if(!selection||!Array.isArray(selection.packages)||!selection.packages.length||!selection.games)throw Error("invalid manifest");
  const stageRows=[],prodRows=[];
  for(const p of selection.packages){
    const g=selection.games[p.game];
    if(!g||typeof p.sku!=="string"||!p.sku||seen.has(p.sku)||typeof g.playerRequired!=="boolean"||typeof g.serverRequired!=="boolean"||!["text","select"].includes(g.serverInput)||!Array.isArray(g.serverOptions)||g.serverOptions.some(s=>typeof s!=="string"))throw Error("invalid or duplicate manifest entry");
    seen.add(p.sku);
    const title=p.denomination+" — "+p.region;
    stageRows.push("("+[quote(p.sku),quote(p.game),quote(p.region),quote(title),quote(g.storeGame),String(g.playerRequired),String(g.serverRequired),quote(g.serverInput),quote(JSON.stringify(g.serverOptions))+"::jsonb",quote(g.serverLabel)].join(",")+")");
    prodRows.push("("+[quote(p.sku),quote(g.storeGame),quote(title)].join(",")+")");
  }
  return {
    staging:"WITH expected(sku,supplier_game,region,title,store_game,player_required,server_required,server_input,server_options,server_label) AS (VALUES "+stageRows.join(",\n")+"), actual AS (SELECT s.sku,s.game,s.region,p.title,g.name AS store_game,p.price_usd,p.active AS package_active, m.active AS mapping_active,sp.enabled AS provider_enabled,c.active AS catalog_active,c.currency,c.cost,cg.active AS catalog_game_active,gm.active AS game_mapping_active,gs.player_id_required,gs.server_id_required,gs.server_input_type,gs.server_options,gs.server_label FROM mmgs_packetup_staging_20270102 s JOIN packages p ON p.id=s.package_id JOIN games g ON g.id=p.game_id JOIN supplier_package_mappings m ON m.package_id=p.id AND m.supplier_package_code=s.sku JOIN supplier_providers sp ON sp.id=m.provider_id AND sp.code='PACKETUP' JOIN supplier_catalog_packages c ON c.id=m.supplier_catalog_package_id AND c.provider_id=sp.id AND c.supplier_package_code=s.sku JOIN supplier_catalog_games cg ON cg.id=c.supplier_game_id AND cg.provider_id=sp.id AND cg.supplier_game_code=s.game JOIN supplier_game_mappings gm ON gm.game_id=p.game_id AND gm.provider_id=sp.id AND gm.supplier_catalog_game_id=cg.id LEFT JOIN game_topup_settings gs ON gs.game_id=p.game_id) SELECT (SELECT count(*) FROM expected) expected,(SELECT count(*) FROM actual) actual,count(*) FILTER(WHERE a.sku IS NULL) missing,count(*) FILTER(WHERE a.sku IS NOT NULL AND (a.game,a.region,a.title,a.store_game) IS DISTINCT FROM (e.supplier_game,e.region,e.title,e.store_game)) identity_mismatch,count(*) FILTER(WHERE a.sku IS NOT NULL AND (a.player_id_required,a.server_id_required,a.server_input_type,a.server_options,a.server_label) IS DISTINCT FROM (e.player_required,e.server_required,e.server_input,e.server_options,e.server_label)) field_mismatch,count(*) FILTER(WHERE a.sku IS NOT NULL AND (a.price_usd IS DISTINCT FROM a.cost OR a.cost<=0 OR a.cost IS NULL OR a.currency<>'USD')) price_mismatch,count(*) FILTER(WHERE a.sku IS NOT NULL AND (a.package_active<>0 OR a.mapping_active OR a.provider_enabled OR a.catalog_active OR a.catalog_game_active OR a.game_mapping_active)) active_rows,(SELECT count(*) FROM actual a LEFT JOIN expected e ON e.sku=a.sku WHERE e.sku IS NULL) unexpected FROM expected e LEFT JOIN actual a ON a.sku=e.sku",
    production:"WITH expected(sku,game,title) AS (VALUES "+prodRows.join(",\n")+"), game_counts AS (SELECT game,count(g.id) AS n FROM (SELECT DISTINCT game FROM expected) e LEFT JOIN games g ON g.name=e.game GROUP BY game), package_counts AS (SELECT e.sku,count(p.id) AS n,count(p.id) FILTER(WHERE p.active=1) active FROM expected e LEFT JOIN games g ON g.name=e.game LEFT JOIN packages p ON p.game_id=g.id AND p.title=e.title GROUP BY e.sku) SELECT (SELECT count(*) FROM game_counts WHERE n=1) existing_curated_games,(SELECT count(*) FROM game_counts WHERE n=0) new_games,(SELECT count(*) FROM game_counts WHERE n>1) ambiguous_games,(SELECT count(*) FROM package_counts WHERE n=1) exact_existing_titles,(SELECT count(*) FROM package_counts WHERE n>1) ambiguous_titles,(SELECT count(*) FROM package_counts WHERE n=0) new_titles,(SELECT sum(active) FROM package_counts) active_exact_titles,(SELECT count(*) FROM packages p JOIN games g ON p.game_id=g.id WHERE p.active=1 AND NOT EXISTS(SELECT 1 FROM expected e WHERE g.name=e.game AND p.title=e.title)) active_legacy_titles"
  };
}
function assessAudit({staging,production,counts},selection=manifest){
  const n=selection.packages.length,g=Object.keys(selection.games).length;
  const failures=[];
  function expect(obj,key,value){if(!obj||!Object.hasOwn(obj,key)||!/^\d+$/.test(String(obj[key]))||Number(obj[key])!==value)failures.push(key);}
  expect(staging,"expected",n);expect(staging,"actual",n);
  for(const k of ["missing","identity_mismatch","field_mismatch","price_mismatch","active_rows","unexpected"])expect(staging,k,0);
  for(const k of ["ambiguous_games","ambiguous_titles","active_exact_titles"])expect(production,k,0);
  if(!production||!/^\d+$/.test(String(production.existing_curated_games))||!/^\d+$/.test(String(production.new_games))||Number(production.existing_curated_games)+Number(production.new_games)!==g)failures.push("game_total");
  if(!production||!/^\d+$/.test(String(production.exact_existing_titles))||!/^\d+$/.test(String(production.new_titles))||Number(production.exact_existing_titles)+Number(production.new_titles)!==n)failures.push("package_total");
  for(const k of ["enabled_providers","active_mappings","open_jobs"])expect(counts,k,0);
  if(!production||!/^\d+$/.test(String(production.active_legacy_titles)))failures.push("active_legacy_titles");
  const holdLegacy=Number(production?.active_legacy_titles||0)>0;
  return {catalogAuditPassed:failures.length===0,failures,legacyActivePackages:holdLegacy?Number(production.active_legacy_titles):0,requiresLegacyDisposition:holdLegacy,activationApproved:false,writeAllowed:false};
}
if(require.main===module){
  const mode=process.argv[2];
  if(!["staging","production"].includes(mode)||process.argv.length!==3){console.error("Usage: node scripts/packetup-release-audit.js staging|production");process.exitCode=1;}
  else process.stdout.write(buildAuditQueries()[mode]+";\n");
}
module.exports={buildAuditQueries,assessAudit};
