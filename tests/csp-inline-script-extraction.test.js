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
    const tags = [...html.matchAll(/<script\b([^>]*)>/gi)];
    assert.ok(tags.length > 0, "page contains a script tag");
    assert.ok(tags.every(([, attrs]) => /\bsrc\s*=/i.test(attrs)), "all script tags use src attributes");
    assert.ok(fs.statSync(path.join(root, script)).isFile(), "external script file exists");
    assert.ok(!/\son[a-z]+\s*=\s*["']/i.test(html), "page markup has no inline event attributes");
  });
}

test("page JavaScript contains no inline event-handler attributes",()=>{ for(const file of ["public/js/customer-page.js","public/js/admin-page.js"]){ const source=fs.readFileSync(path.join(root,file),"utf8"); assert.ok(!/\son[a-z]+\s*=\s*["']/i.test(source),file+" has no inline event-handler attributes"); } });

test("customer page JS uses listeners for image errors",()=>{ const source=fs.readFileSync(path.join(root,"public/js/customer-page.js"),"utf8"); assert.ok(!source.includes("onerror=")); assert.ok(source.includes("addEventListener(")); });
