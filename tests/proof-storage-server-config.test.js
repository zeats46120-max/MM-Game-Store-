"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const net = require("node:net");
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const path = require("node:path");
const { assertDisposableTestDatabase } = require("./test-database-safety");
if (process.env.DATABASE_URL) assertDisposableTestDatabase(process.env.DATABASE_URL, "customer_order_privacy_test");
const { setTimeout: delay } = require("node:timers/promises");

const ROOT = path.join(__dirname, "..");

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
    server.on("error", reject);
  });
}

async function launchServer({ port, driver }) {
  const env = {
    ...process.env,
    PORT: String(port),
    NODE_ENV: "test",
    DATABASE_URL: process.env.DATABASE_URL,
    SESSION_SECRET: "server-storage-config-test-session-secret-123456"
  };
  delete env.PROOF_STORAGE_DRIVER;
  delete env.PROOF_R2_ENDPOINT;
  delete env.PROOF_R2_REGION;
  delete env.PROOF_R2_BUCKET;
  delete env.PROOF_R2_ACCESS_KEY_ID;
  delete env.PROOF_R2_SECRET_ACCESS_KEY;

  if (driver === "r2") {
    env.PROOF_STORAGE_DRIVER = "r2";
    env.PROOF_R2_ENDPOINT = "https://0123456789abcdef.r2.cloudflarestorage.com";
    env.PROOF_R2_REGION = "auto";
    env.PROOF_R2_BUCKET = "synthetic-browserless-test-bucket";
    env.PROOF_R2_ACCESS_KEY_ID = "synthetic-test-access-key";
    env.PROOF_R2_SECRET_ACCESS_KEY = "synthetic-test-secret-key-not-a-real-credential";
  }

  const child = spawn(process.execPath, ["server.pg.js"], {
    cwd: ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"]
  });
  let logs = "";
  const append = chunk => { logs = (logs + chunk.toString()).slice(-20000); };
  child.stdout.on("data", append);
  child.stderr.on("data", append);

  const expectedLine = `[PROOF_STORAGE] selected driver: ${driver || "local"}`;
  const started = Date.now();
  while (Date.now() - started < 30000) {
    if (logs.includes(expectedLine) && logs.includes("MM GAME STORE PostgreSQL server ready")) {
      return { child, logs };
    }
    if (child.exitCode !== null) {
      throw new Error(`Server exited before selecting storage driver. Logs:\n${logs}`);
    }
    await delay(100);
  }
  child.kill("SIGKILL");
  throw new Error(`Server did not select ${driver || "local"} storage in time. Logs:\n${logs}`);
}

async function stopServer(child) {
  if (child.exitCode !== null) return;
  await new Promise(resolve => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve();
    }, 2000);
    timer.unref();
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill("SIGTERM");
  });
}

test("server selects local proof storage when driver is unset and R2 when explicitly configured", {
  skip: !process.env.DATABASE_URL && "DATABASE_URL is required for server-level storage configuration coverage"
}, async () => {
  const localPort = await getFreePort();
  const local = await launchServer({ port: localPort });
  try {
    assert.match(local.logs, /\[PROOF_STORAGE\] selected driver: local/);
    const uploadDirectory = fs.lstatSync(path.join(ROOT, "uploads"));
    assert.ok(uploadDirectory.isDirectory() && !uploadDirectory.isSymbolicLink());
    assert.equal(uploadDirectory.mode & 0o077, 0, "proof upload directory must be private (0700)");
  } finally {
    await stopServer(local.child);
  }

  const r2Port = await getFreePort();
  const r2 = await launchServer({ port: r2Port, driver: "r2" });
  try {
    assert.match(r2.logs, /\[PROOF_STORAGE\] selected driver: r2/);
    assert.ok(!r2.logs.includes("synthetic-test-secret-key-not-a-real-credential"), "server must never log object storage credentials");
  } finally {
    await stopServer(r2.child);
  }
});

test("missing production proof storage stops startup before PostgreSQL initialization", async () => {
  const { promisify } = require("node:util");
  const execFile = promisify(require("node:child_process").execFile);
  // An unavailable loopback database ensures that any DB-first startup fails this assertion.
  await assert.rejects(execFile(process.execPath, ["server.pg.js"], {
    cwd: ROOT,
    timeout: 10000,
    env: {
      NODE_ENV: "production",
      PROOF_STORAGE_DRIVER: "",
      DATABASE_URL: "postgresql://localhost:1/customer_order_privacy_test",
      SESSION_SECRET: require("node:crypto").randomUUID()
    }
  }), error => error.code === 1 &&
      error.stderr.includes("Production proof storage must explicitly use a durable S3 or R2 backend") &&
      !error.stderr.includes("ECONNREFUSED"));
});
