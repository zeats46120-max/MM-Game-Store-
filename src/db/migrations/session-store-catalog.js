"use strict";

const { verifySchemaCatalog } = require("./catalog-probes");

const freeze = value => {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
};

// This descriptor is source-derived from session-store-callback.js and is
// independently exercised against disposable PostgreSQL in integration tests.
const SESSION_STORE_CATALOG = freeze({
  relations: [{
    name: "session",
    kind: "r",
    persistence: "p",
    sequences: [],
    columns: [
      {
        name: "sid",
        dataType: "character varying",
        notNull: true,
        identityKind: "",
        generatedKind: "",
        defaultExpression: null,
        collation: {
          name: "default",
          schema: "pg_catalog",
          provider: "d",
          deterministic: true
        }
      },
      {
        name: "sess",
        dataType: "json",
        notNull: true,
        identityKind: "",
        generatedKind: "",
        defaultExpression: null,
        collation: null
      },
      {
        name: "expire",
        dataType: "timestamp(6) without time zone",
        notNull: true,
        identityKind: "",
        generatedKind: "",
        defaultExpression: null,
        collation: null
      }
    ],
    constraints: [{
      name: "session_pkey",
      type: "p",
      definition: "PRIMARY KEY (sid)",
      validated: true,
      deferrable: false,
      initiallyDeferred: false,
      noInherit: false
    }],
    indexes: [
      {
        name: "IDX_session_expire",
        definition: 'CREATE INDEX "IDX_session_expire" ON session USING btree (expire)',
        valid: true,
        ready: true,
        live: true,
        uniqueIndex: false,
        primaryIndex: false,
        exclusionIndex: false,
        nullsNotDistinct: false
      },
      {
        name: "session_pkey",
        definition: "CREATE UNIQUE INDEX session_pkey ON session USING btree (sid)",
        valid: true,
        ready: true,
        live: true,
        uniqueIndex: true,
        primaryIndex: true,
        exclusionIndex: false,
        nullsNotDistinct: false
      }
    ]
  }]
});

async function verifySessionStoreCatalog(client, schema) {
  return verifySchemaCatalog({ client, schema, expected: SESSION_STORE_CATALOG });
}

module.exports = Object.freeze({
  SESSION_STORE_CATALOG,
  verifySessionStoreCatalog
});
