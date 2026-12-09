"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const html = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf8");

function countId(id) {
  return [...html.matchAll(new RegExp('\\\\bid=["\\\\']' + id + '["\\\\']', "g"))].length;
}

test("wallet UI has unique navigation, view, form, and feedback targets", () => {
  const ids = [
    "walletMessage",
    "walletHomeView",
    "walletDepositView",
    "walletWithdrawalView",
    "walletActivityView",
    "walletDepositForm",
    "walletWithdrawalForm",
    "walletDeposits",
    "walletWithdrawals",
    "walletTransactions"
  ];

  for (const id of ids) assert.equal(countId(id), 1, id + " must exist exactly once");

  const targets = [...html.matchAll(/data-wallet-view="([^"]+)"/g)].map(match => match[1]);
  const validTargets = new Set(["home", "deposit", "withdraw", "activity"]);
  assert.ok(targets.length >= 6, "wallet navigation controls should be present");
  for (const target of targets) assert.ok(validTargets.has(target), "unknown wallet view: " + target);

  for (const viewId of ["walletDepositView", "walletWithdrawalView", "walletActivityView"]) {
    assert.match(html, new RegExp('<section id="' + viewId + '" class="wallet-view" hidden>'));
  }
});

test("deposit feedback is outside hidden wallet subviews so customers can see it", () => {
  const message = html.indexOf('id="walletMessage"');
  const home = html.indexOf('id="walletHomeView"');
  const deposit = html.indexOf('id="walletDepositView"');
  const withdrawal = html.indexOf('id="walletWithdrawalView"');
  assert.ok(message >= 0 && message < home, "walletMessage must be in the shared wallet area");
  assert.ok(deposit > message && withdrawal > message, "shared feedback must precede the hidden subviews");
  assert.equal(countId("walletMessage"), 1, "walletMessage must not be duplicated");
});
