#!/bin/sh
set -eu

node <<'NODE'
"use strict";

const { spawn } = require("node:child_process");

const port = 3100;
const child = spawn(process.execPath, ["server.pg.js"], {
  env: { ...process.env, PORT: String(port) },
  stdio: ["ignore", "pipe", "pipe"]
});

let output = "";
let exited = false;
let exitCode = null;

function append(chunk) {
  output = (output + chunk.toString()).slice(-12000);
}
child.stdout.on("data", append);
child.stderr.on("data", append);
child.on("exit", (code) => {
  exited = true;
  exitCode = code;
});

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

(async () => {
  const deadline = Date.now() + 25000;
  let response = null;
  let lastError = null;

  try {
    while (Date.now() < deadline) {
      if (exited) throw new Error(`Server exited before health check (code ${exitCode}).`);
      try {
        response = await fetch(`http://127.0.0.1:${port}/health`, {
          signal: AbortSignal.timeout(1500)
        });
        if (response.status === 200) break;
        lastError = new Error(`Unexpected health status: ${response.status}`);
      } catch (error) {
        lastError = error;
      }
      await delay(250);
    }

    if (!response || response.status !== 200) {
      throw new Error(`Health endpoint did not become ready: ${lastError?.message || "timeout"}`);
    }

    const body = await response.json();
    if (!body || body.ok !== true) {
      throw new Error("Health endpoint returned an unexpected response body.");
    }

    if (!output.includes("MM GAME STORE PostgreSQL server ready")) {
      throw new Error("Application did not report PostgreSQL server readiness.");
    }

    process.stdout.write(output);
    process.stdout.write("FULL APPLICATION STARTUP AND /health HTTP SMOKE: PASS\\n");
  } catch (error) {
    process.stderr.write(output);
    process.stderr.write(`${error.message}\\n`);
    process.exitCode = 1;
  } finally {
    if (!exited) {
      child.kill("SIGTERM");
      await Promise.race([
        new Promise((resolve) => child.once("exit", resolve)),
        delay(3000)
      ]);
      if (!exited) child.kill("SIGKILL");
    }
  }
})();
NODE
