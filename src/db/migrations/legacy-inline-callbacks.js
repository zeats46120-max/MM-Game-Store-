"use strict";

const PAYLOADS = require("./legacy-sql-payloads");

function assertTransactionClient(client) {
  // pg.Pool also has query(), but only a checked-out PoolClient has release().
  // Requiring that capability prevents accidental per-query pool connections.
  if (!client || typeof client.query !== "function" || typeof client.release !== "function") {
    throw new TypeError("A checked-out PostgreSQL client with query() and release() is required");
  }
}

/**
 * Execute exactly one captured WEB startup statement on the caller's client.
 * The caller chooses ordering and transaction boundaries; this function owns neither.
 */
async function applyInlineStartupStatement(client, fixtureId) {
  assertTransactionClient(client);
  if (typeof fixtureId !== "string" ||
      !/^WEB-[0-9]{3}$/.test(fixtureId) ||
      !Object.prototype.hasOwnProperty.call(PAYLOADS, fixtureId)) {
    throw new TypeError("Unknown inline startup SQL fixture ID");
  }
  return client.query(PAYLOADS[fixtureId]);
}

module.exports = Object.freeze({ applyInlineStartupStatement });
