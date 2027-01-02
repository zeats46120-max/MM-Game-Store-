"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const manifest=require("../scripts/packetup-curated-release.json");
const {buildAuditQueries,assessAudit}=require("../scripts/packetup-release-audit");
const fixture={staging:{"expected":"350","actual":"350","missing":"0","identity_mismatch":"0","field_mismatch":"0","price_mismatch":"0","active_rows":"0","unexpected":"0"},production:{"existing_curated_games":"15","new_games":"5","ambiguous_games":"0","exact_existing_titles":"0","ambiguous_titles":"0","new_titles":"350","active_exact_titles":"0","active_legacy_titles":"9"},counts:{"enabled_providers":"0","active_mappings":"0","open_jobs":"0"}};
test("readonly queries include each exact planned SKU and only select",()=>{
 const sql=buildAuditQueries();
 for(const key of ["staging","production"]){assert.match(sql[key],/^WITH expected/);assert.doesNotMatch(sql[key],/\b(?:INSERT INTO|UPDATE |DELETE FROM|DROP TABLE|ALTER TABLE|CREATE TABLE)\b/i);for(const p of manifest.packages)assert.ok(sql[key].includes("'"+p.sku+"'"))}
});
test("verified 350 SKU audit permits planning only and identifies nine legacy live packages",()=>{
 const a=assessAudit(fixture);assert.equal(a.catalogAuditPassed,true);assert.equal(a.legacyActivePackages,9);assert.equal(a.requiresLegacyDisposition,true);assert.equal(a.activationApproved,false);assert.equal(a.writeAllowed,false);
});
test("mismatched or missing results fail closed",()=>{
 for(const key of ["missing","identity_mismatch","field_mismatch","price_mismatch","active_rows","unexpected"]){const a=assessAudit({...fixture,staging:{...fixture.staging,[key]:"1"}});assert.equal(a.catalogAuditPassed,false);assert.ok(a.failures.includes(key));}
 for(const key of ["enabled_providers","active_mappings","open_jobs"]){assert.equal(assessAudit({...fixture,counts:{...fixture.counts,[key]:1}}).catalogAuditPassed,false)}
 assert.equal(assessAudit({...fixture,production:{...fixture.production,ambiguous_titles:"1"}}).catalogAuditPassed,false);
 assert.equal(assessAudit({...fixture,staging:{...fixture.staging,actual:null}}).catalogAuditPassed,false);
});
test("duplicate manifest entry is rejected",()=>{assert.throws(()=>buildAuditQueries({...manifest,packages:[manifest.packages[0],manifest.packages[0]]}),/duplicate/)});
