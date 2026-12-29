"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { launchBrowserPage } = require("../scripts/ci-browser-launch");

const quietLogger = { log() {}, warn() {} };

test("browser launcher retries page-creation failures and closes failed candidates", async () => {
  let launches = 0;
  const closed = [];
  const expectedPage = { id: "ready" };
  const chromium = {
    async launch(options) {
      launches += 1;
      const attempt = launches;
      assert.equal(options.headless, true);
      assert.equal(options.timeout, 45000);
      return {
        on() {},
        async newPage() {
          if (attempt < 3) throw new Error("synthetic page creation failure " + attempt);
          return expectedPage;
        },
        async close() { closed.push(attempt); }
      };
    }
  };
  const result = await launchBrowserPage({
    chromium, logger: quietLogger, retryDelayMs: 0
  });
  assert.equal(launches, 3);
  assert.deepEqual(closed, [1, 2]);
  assert.equal(result.page, expectedPage);
});

test("browser launcher fails closed after bounded retries and cleans every candidate", async () => {
  let launches = 0;
  const closed = [];
  const chromium = {
    async launch() {
      launches += 1;
      const attempt = launches;
      return {
        on() {},
        async newPage() { throw new Error("synthetic page failure"); },
        async close() { closed.push(attempt); }
      };
    }
  };
  await assert.rejects(
    launchBrowserPage({ chromium, logger: quietLogger, retryDelayMs: 0 }),
    /synthetic page failure/
  );
  assert.equal(launches, 3);
  assert.deepEqual(closed, [1, 2, 3]);
});
