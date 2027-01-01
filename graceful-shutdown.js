"use strict";

function installGracefulShutdown({
  server,
  pool,
  stopTasks = [],
  processRef = process,
  logger = console,
  timeoutMs = 10000,
  exit = code => processRef.exit(code)
}) {
  if (!server || typeof server.close !== "function") {
    throw new TypeError("A running HTTP server is required");
  }
  if (!pool || typeof pool.end !== "function") {
    throw new TypeError("A PostgreSQL pool is required");
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new TypeError("Invalid shutdown timeout");
  }

  let shutdownPromise = null;

  const shutdown = signal => {
    if (shutdownPromise) return shutdownPromise;

    shutdownPromise = (async () => {
      logger.info("Graceful shutdown started:", signal);

      let exitCode = 0;
      for (const stop of stopTasks) {
        try {
          if (typeof stop === "function") await stop();
        } catch (error) {
          logger.error("Background task stop failed:", error.message);
          exitCode = 1;
        }
      }

      let timer;
      let closeError = null;
      try {
        const closeResult = await Promise.race([
          new Promise(resolve => {
            try {
              server.close(error => resolve(error || null));
            } catch (error) {
              resolve(error);
            }
          }),
          new Promise(resolve => {
            timer = setTimeout(() => {
              try { server.closeAllConnections?.(); } catch (_) {}
              resolve(new Error("HTTP server shutdown timed out"));
            }, timeoutMs);
          })
        ]);
        closeError = closeResult;
      } finally {
        if (timer) clearTimeout(timer);
      }

      if (closeError) exitCode = 1;
      try {
        await pool.end();
      } catch (error) {
        logger.error("PostgreSQL pool shutdown failed:", error.message);
        exitCode = 1;
      }

      if (closeError) logger.error("HTTP server shutdown failed:", closeError.message);
      logger.info("Graceful shutdown finished with exit code:", exitCode);
      exit(exitCode);
      return exitCode;
    })();

    return shutdownPromise;
  };

  const onSigterm = () => { void shutdown("SIGTERM"); };
  const onSigint = () => { void shutdown("SIGINT"); };
  processRef.on("SIGTERM", onSigterm);
  processRef.on("SIGINT", onSigint);

  return {
    shutdown,
    removeListeners() {
      processRef.removeListener("SIGTERM", onSigterm);
      processRef.removeListener("SIGINT", onSigint);
    }
  };
}

module.exports = { installGracefulShutdown };
