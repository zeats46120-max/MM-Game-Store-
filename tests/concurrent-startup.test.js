"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const net = require("node:net");
const { spawn } = require("node:child_process");
const { setTimeout: delay } = require("node:timers/promises");
const bcrypt = require("bcryptjs");
const { createIsolatedTestDatabase } = require("./helpers/isolated-test-db");

const ROOT = path.join(__dirname, "..");

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
    server.on("error", reject);
  });
}

function spawnAppServer({ port, databaseUrl, adminHash }) {
  const child = spawn(process.execPath, ["server.pg.js"], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      NODE_ENV: "test",
      DATABASE_URL: databaseUrl,
      SESSION_SECRET: "concurrent-startup-regression-secret-1234567890",
      ADMIN_USERNAME: "Amiga",
      ADMIN_PASSWORD_HASH: adminHash,
      PROOF_STORAGE_DRIVER: "local",
      SUPPLIER_LIVE_ORDERS_ENABLED: "false",
      PACKETUP_API_KEY: "",
      PACKETUP_API_SECRET: "",
      HEXZ_API_KEY: "",
      HEXZ_API_SECRET: ""
    },
    stdio: ["ignore", "pipe", "pipe"]
  });

  let logs = "";
  const append = chunk => {
    logs = (logs + chunk.toString()).slice(-16000);
  };
  child.stdout.on("data", append);
  child.stderr.on("data", append);

  return {
    child,
    getLogs: () => logs,
    async waitReady(timeoutMs = 30000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (logs.includes("MM GAME STORE PostgreSQL server ready")) {
          const res = await fetch(`http://127.0.0.1:${port}/health`);
          assert.equal(res.status, 200, `Expected /health 200 on port ${port}`);
          return;
        }
        if (child.exitCode !== null) {
          throw new Error(`App server exited early (code=${child.exitCode}):\n${logs}`);
        }
        await delay(150);
      }
      throw new Error(`Timed out waiting for app server on port ${port}:\n${logs}`);
    },
    async stop() {
      if (child.exitCode === null) {
        child.kill("SIGTERM");
        await delay(300);
        if (child.exitCode === null) child.kill("SIGKILL");
      }
    }
  };
}

test("concurrent and repeated app startup against one isolated PostgreSQL database completes without pg_type_typname_nsp_index race", {
  skip: !process.env.DATABASE_URL && "DATABASE_URL is required"
}, async () => {
  const isolatedDb = await createIsolatedTestDatabase(process.env.DATABASE_URL, "concurrent_boot");
  const adminHash = await bcrypt.hash("concurrent-boot-password", 4);
  const servers = [];

  try {
    const [portA, portB, portC] = await Promise.all([getFreePort(), getFreePort(), getFreePort()]);

    // 1. Launch two app servers concurrently against the exact same fresh PostgreSQL database.
    const serverA = spawnAppServer({ port: portA, databaseUrl: isolatedDb.databaseUrl, adminHash });
    const serverB = spawnAppServer({ port: portB, databaseUrl: isolatedDb.databaseUrl, adminHash });
    servers.push(serverA, serverB);

    await Promise.all([serverA.waitReady(), serverB.waitReady()]);

    assert.doesNotMatch(serverA.getLogs(), /pg_type_typname_nsp_index|SERVER START FAILED/);
    assert.doesNotMatch(serverB.getLogs(), /pg_type_typname_nsp_index|SERVER START FAILED/);

    // 2. Repeated startup against the already-initialized database (all tables/types pre-existing).
    const serverC = spawnAppServer({ port: portC, databaseUrl: isolatedDb.databaseUrl, adminHash });
    servers.push(serverC);
    await serverC.waitReady();
    assert.doesNotMatch(serverC.getLogs(), /pg_type_typname_nsp_index|SERVER START FAILED/);
  } finally {
    await Promise.all(servers.map(s => s.stop()));
    await isolatedDb.cleanup();
  }
});
