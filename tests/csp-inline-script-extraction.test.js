"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
for (const [page, script] of [
  ["public/index.html", "public/js/customer-page.js"],
  ["public/admin.html", "public/js/admin-page.js"],
]) {
  test(page + " loads its JavaScript from a same-origin external file", () => {
    const html = fs.readFileSync(path.join(root, page), "utf8");
    const expectedTag = '<script src="/js/' + path.basename(script) + '"></script>';
    assert.ok(html.includes(expectedTag), "expected external script tag is present");
    const cssName = page.includes("admin") ? "admin-page.css" : "customer-page.css";
    assert.ok(html.includes('<link rel="stylesheet" href="/css/' + cssName + '">'), "external same-origin stylesheet is present");
    assert.ok(!/<style\b/i.test(html), "page has no inline style blocks");
    const tags = [...html.matchAll(/<script\b([^>]*)>/gi)];
    assert.ok(tags.length > 0, "page contains a script tag");
    assert.ok(tags.every(([, attrs]) => /\bsrc\s*=/i.test(attrs)), "all script tags use src attributes");
    assert.ok(fs.statSync(path.join(root, script)).isFile(), "external script file exists");
    assert.ok(!/\son[a-z]+\s*=\s*["']/i.test(html), "page markup has no inline event attributes");
  });
}

test("page JavaScript contains no inline event-handler attributes",()=>{ for(const file of ["public/js/customer-page.js","public/js/admin-page.js"]){ const source=fs.readFileSync(path.join(root,file),"utf8"); assert.ok(!/\son[a-z]+\s*=\s*["']/i.test(source),file+" has no inline event-handler attributes"); } });

test("customer page JS uses listeners for image errors",()=>{ const source=fs.readFileSync(path.join(root,"public/js/customer-page.js"),"utf8"); assert.ok(!source.includes("onerror=")); assert.ok(source.includes("addEventListener(")); });

test("external page stylesheets exist and are non-empty",()=>{ for(const file of ["public/css/customer-page.css","public/css/admin-page.css"]){ const css=fs.readFileSync(path.join(root,file),"utf8"); assert.ok(css.trim().length>0,file+" is not empty"); } });

test("page markup contains no inline style attributes",()=>{ for(const file of ["public/index.html","public/admin.html"]){ const source=fs.readFileSync(path.join(root,file),"utf8"); assert.ok(!/\sstyle\s*=/i.test(source),file+" has inline style attributes"); } });
test("page templates keep only explicitly dynamic style attributes",()=>{ for(const file of ["public/js/customer-page.js","public/js/admin-page.js"]){ const source=fs.readFileSync(path.join(root,file),"utf8"); const attrs=[...source.matchAll(/\sstyle\s*=\s*(["'])(.*?)\1/gs)].map(match=>match[2]); assert.ok(attrs.length>0,file+" dynamic style sites are accounted for"); assert.ok(attrs.every(value=>value.includes("${")||/\'\s*\+/.test(value)),file+" static styles must use external CSS classes"); } });
test("CSP Report-Only is opt-in, reports violations, and does not enable enforcement by default",()=>{
  const source=fs.readFileSync(path.join(root,"server.pg.js"),"utf8");
  assert.ok(source.includes('process.env.CSP_REPORT_ONLY==="true"'),"Report-Only requires an explicit environment opt-in");
  assert.ok(source.includes("reportOnly:true"),"Helmet is configured in report-only mode");
  assert.ok(source.includes('styleSrcAttr:["\'none\'"]'),"inline style attributes are reported");
  assert.ok(source.includes('reportUri:["/api/csp-report"]'),"violations have a report endpoint");
  assert.ok(source.includes('app.post("/api/csp-report",cspReportLimiter'),"report endpoint is rate limited");
  assert.ok(source.includes('max:30'),"report endpoint has a bounded request rate");
  assert.ok(source.includes('"application/reports+json"'),"modern Reporting API payloads are parsed");
  assert.ok(source.includes('payload.find(item=>item?.type==="csp-violation")?.body'),"modern Reporting API reports are normalized");
  assert.ok(source.includes('app.use(express.json({type:["application/csp-report","application/reports+json"],limit:"8kb"}))'),"report payload size is bounded");
  assert.ok(source.includes("connectSrc:[\"'self'\",\"http://127.0.0.1:41737\"]"),"only the explicit read-only Owner Server bridge origin is allowed");
  assert.ok(!/unsafe-inline|unsafe-eval/.test(source),"policy does not permit unsafe inline code or eval");
});
