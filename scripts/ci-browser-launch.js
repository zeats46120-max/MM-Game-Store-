"use strict";

async function launchBrowserPage({
  chromium,
  label = "BROWSER",
  viewport = { width: 1280, height: 800 },
  attempts = 3,
  timeout = 45000,
  dumpio = false,
  retryDelayMs = 1500,
  logger = console
}) {
  if (!chromium || typeof chromium.launch !== "function") {
    throw new TypeError("A Playwright Chromium launcher is required");
  }
  const args = [
    "--no-sandbox",
    "--disable-gpu",
    "--disable-gpu-sandbox",
    "--disable-dev-shm-usage",
    "--disable-crashpad-for-testing",
    "--disable-background-networking",
    "--disable-extensions"
  ];
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let candidate;
    try {
      candidate = await chromium.launch({ headless: true, timeout, dumpio, args });
      candidate.on("disconnected", () => {
        logger.warn(label + ": Chromium disconnected (attempt " + attempt + ")");
      });
      const page = await candidate.newPage({ viewport });
      logger.log(label + ": page created on launch attempt " + attempt);
      return { browser: candidate, page };
    } catch (error) {
      lastError = error;
      if (candidate) await candidate.close().catch(() => {});
      logger.warn(label + ": launch/page attempt " + attempt + " failed: " + error.message);
      if (attempt < attempts && retryDelayMs > 0) {
        await new Promise(resolve => setTimeout(resolve, retryDelayMs * attempt));
      }
    }
  }
  throw lastError || new Error("Unable to create browser page after " + attempts + " attempts");
}

module.exports = { launchBrowserPage };
