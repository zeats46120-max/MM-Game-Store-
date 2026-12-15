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
    assert.match(html, new RegExp('<script\\s+src=["\\']/' + script.replace("public/", "") + '["\\']\\s*>\\s*</script>', "i"));
    assert.doesNotMatch(html, /<script\\b(?![^>]*\\bsrc\\s*=)[^>]*>[\\s\\S]*?<\\/script\\s*>/i);
    assert.ok(fs.statSync(path.join(root, script)).isFile());
  });
}
