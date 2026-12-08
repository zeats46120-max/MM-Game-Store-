"use strict";

const REFERRAL_LEVELS = Object.freeze([
  Object.freeze({ level: 1, basisPoints: 100 }),
  Object.freeze({ level: 2, basisPoints: 30 }),
  Object.freeze({ level: 3, basisPoints: 15 }),
  Object.freeze({ level: 4, basisPoints: 5 })
]);

function calculateReferralRewards(depositAmount) {
  let amount;
  try {
    amount = BigInt(depositAmount);
  } catch {
    throw new TypeError("Deposit amount must be a positive integer");
  }
  if (amount <= 0n) {
    throw new RangeError("Deposit amount must be a positive integer");
  }

  return REFERRAL_LEVELS.map(({ level, basisPoints }) => ({
    level,
    rate: basisPoints / 100,
    amount: (amount * BigInt(basisPoints)) / 10000n
  }));
}

module.exports = { calculateReferralRewards };
