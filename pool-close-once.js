"use strict";

function createPoolCloseOnce(pool) {
  if (!pool || typeof pool.end !== "function") {
    throw new TypeError("A PostgreSQL pool with an end() method is required");
  }

  let closePromise = null;
  return function closePoolOnce() {
    if (!closePromise) {
      closePromise = Promise.resolve().then(() => pool.end());
    }
    return closePromise;
  };
}

module.exports = { createPoolCloseOnce };
