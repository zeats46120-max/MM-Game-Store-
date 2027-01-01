"use strict";

const CREATE_SESSION_TABLE = `
CREATE TABLE IF NOT EXISTS "session" (
  "sid" varchar NOT NULL COLLATE "default",
  "sess" json NOT NULL,
  "expire" timestamp(6) NOT NULL,
  CONSTRAINT "session_pkey" PRIMARY KEY ("sid")
)
`;

const CREATE_SESSION_EXPIRY_INDEX = `
CREATE INDEX IF NOT EXISTS "IDX_session_expire"
ON "session" ("expire")
`;

async function applySessionStoreSchema(client) {
  // pg.Pool also has query(), but only a checked-out PoolClient has release().
  // Requiring that capability prevents accidental per-query pool connections.
  if (!client || typeof client.query !== "function" || typeof client.release !== "function") {
    throw new TypeError("A checked-out PostgreSQL client with query() and release() is required");
  }
  await client.query(CREATE_SESSION_TABLE);
  await client.query(CREATE_SESSION_EXPIRY_INDEX);
}

module.exports = Object.freeze({ applySessionStoreSchema });
