"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");

test("Termux cleanup summary printf formats each emit a physical line break", () => {
  const script = fs.readFileSync(require.resolve("../scripts/termux-mr19-ci.sh"), "utf8");
  const formats = [...script.matchAll(/^\s*printf '([^']+)'/gm)].map(match => match[1]);
  assert.equal(formats.length, 4, "cleanup must write exactly four summary fields");
  const keys = ["result", "exit_status", "commit", "finished_at"];
  const lines = formats.map((format, index) => {
    assert.ok(format.endsWith("\\n"), keys[index] + " format must end in one newline escape");
    assert.ok(!format.endsWith("\\\\n"), keys[index] + " format must not contain a doubled backslash");
    const result = spawnSync("sh", ["-c", "printf '" + format + "' sample"], { encoding: "utf8" });
    assert.equal(result.status, 0, "POSIX printf must accept " + keys[index] + " format");
    assert.ok(result.stdout.endsWith("\n"), keys[index] + " must end with a physical newline");
    assert.ok(!result.stdout.includes("\\n"), keys[index] + " must not emit a literal backslash-n");
    return result.stdout.trimEnd();
  });
  assert.deepEqual(lines.map(line => line.split("=")[0]), keys);
});


test("Termux CI cleanup bounds PostgreSQL shutdown and preserves data when stop fails", () => {
  const script = fs.readFileSync(require.resolve("../scripts/termux-mr19-ci.sh"), "utf8");
  assert.match(script, /timeout -k 5s 20s runuser -u "\$PG_OS_USER" -- pg_ctl -D "\$PGDATA" -m fast -w -t 10 stop/);
  assert.match(script, /cleanup_db_ok=0[\s\S]*?preserving \$TMP/);
  assert.match(script, /if \[ "\$cleanup_db_ok" -eq 1 \]; then\s+rm -rf -- "\$TMP"\s+fi/);
  assert.match(script, /trap - EXIT HUP INT TERM/);
});
