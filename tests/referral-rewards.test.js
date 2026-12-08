"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { calculateReferralRewards } = require("../referral-rewards");

test("uses the agreed four referral rates and exact integer arithmetic", () => {
  const rewards = calculateReferralRewards("100000");
  assert.deepEqual(rewards.map(x => x.level), [1, 2, 3, 4]);
  assert.deepEqual(rewards.map(x => x.rate), [1, 0.3, 0.15, 0.05]);
  assert.deepEqual(rewards.map(x => x.amount), [1000n, 300n, 150n, 50n]);
  assert.equal(rewards.reduce((sum, x) => sum + x.amount, 0n), 1500n);
});

test("rounds each reward down to whole MMK without floating point", () => {
  const rewards = calculateReferralRewards("999");
  assert.deepEqual(rewards.map(x => x.amount), [9n, 2n, 1n, 0n]);
});

test("rejects zero, negative, fractional and invalid amounts", () => {
  for (const value of ["0", "-1", "1.5", "invalid", null, undefined]) {
    assert.throws(() => calculateReferralRewards(value));
  }
});
