"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { buildProofStorageInventory } = require("../proof-storage/inventory");

test("read-only inventory counts local, S3, missing, invalid, duplicate, and unreferenced files without exposing names", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mmgs-proof-inventory-"));
  try {
    await fs.writeFile(path.join(dir, "present.jpg"), "proof-bytes");
    await fs.writeFile(path.join(dir, "unrelated.tmp"), "temp");
    const objectRef = "s3:v1:proofs/v1/" + "a".repeat(48) + ".png";
    const rows = {
      orders: [
        { id: 1, proof_file: "present.jpg" },
        { id: 2, proof_file: "missing.jpg" },
        { id: 3, proof_file: objectRef },
        { id: 4, proof_file: "../unsafe.jpg" }
      ],
      wallet_deposits: [
        { id: 5, proof_file: "present.jpg" },
        { id: 6, proof_file: objectRef }
      ]
    };
    const databaseCalls = [];
    const pool = {
      async query(sql, params) {
        const table = sql.includes("FROM orders ") ? "orders" : "wallet_deposits";
        const afterId = Number(params[0]);
        const limit = Number(params[1]);
        databaseCalls.push({ table, afterId, limit });
        const page = rows[table].filter(row => row.id > afterId).slice(0, limit);
        return { rows: page, rowCount: page.length };
      }
    };
    const summary = await buildProofStorageInventory({ pool, uploadDir: dir, pageSize: 2 });
    assert.deepEqual(summary, {
      tables: { orders: 4, wallet_deposits: 2 },
      totalReferences: 6,
      databasePages: 3,
      localReferences: 3,
      s3References: 2,
      invalidReferences: 1,
      missingLocalFiles: 1,
      nonRegularLocalTargets: 0,
      duplicateReferences: 2,
      diskFiles: 2,
      diskBytes: Buffer.byteLength("proof-bytes") + Buffer.byteLength("temp"),
      unreferencedDiskFiles: 1,
      s3ObjectsVerified: false
    });
    assert.equal(JSON.stringify(summary).includes("present.jpg"), false);
    assert.equal(JSON.stringify(summary).includes("unsafe.jpg"), false);
    assert.deepEqual(databaseCalls, [
      { table: "orders", afterId: 0, limit: 2 },
      { table: "orders", afterId: 2, limit: 2 },
      { table: "orders", afterId: 4, limit: 2 },
      { table: "wallet_deposits", afterId: 0, limit: 2 },
      { table: "wallet_deposits", afterId: 6, limit: 2 }
    ]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("inventory treats an absent local uploads directory as an empty disk inventory", async () => {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), "mmgs-proof-inventory-absent-"));
  try {
    const dir = path.join(parent, "missing");
    const pool = {
      async query() { return { rows: [], rowCount: 0 }; }
    };
    const summary = await buildProofStorageInventory({ pool, uploadDir: dir });
    assert.equal(summary.diskFiles, 0);
    assert.equal(summary.diskBytes, 0);
    assert.equal(summary.missingLocalFiles, 0);
  } finally {
    await fs.rm(parent, { recursive: true, force: true });
  }
});
