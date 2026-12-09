"use strict";

const { pipeline } = require("node:stream/promises");

const ROUTES = Object.freeze([
  { path: "/api/orders/:id/proof", table: "orders", label: "Screenshot ဖွင့်မရပါ။" },
  { path: "/api/wallet/deposits/:id/proof", table: "wallet_deposits", label: "Screenshot မဖွင့်နိုင်ပါ။" }
]);

function statusForProofError(error, runtime) {
  if (error?.code === "PROOF_OBJECT_NOT_FOUND" ||
      error?.code === "UNSAFE_REFERENCE" ||
      error?.code === "PROOF_STORAGE_INVALID_KEY" ||
      error?.code === "PROOF_STORAGE_INVALID_CONTENT_TYPE") return 404;
  if (error?.code === "STORAGE_UNAVAILABLE" ||
      error?.code === "PROOF_STORAGE_INVALID_METADATA" ||
      runtime.driver === "s3") return 503;
  return 500;
}

async function sendPrivateProof(response, runtime, reference, table, id, fallbackMessage) {
  const opened = await runtime.openReference({ reference, table, id });
  response.set("Content-Type", opened.contentType);
  response.set("X-Content-Type-Options", "nosniff");
  response.set("Cache-Control", "private, no-store");
  if (opened.contentLength !== undefined && opened.contentLength !== null) {
    response.set("Content-Length", String(opened.contentLength));
  }

  if (opened.driver === "local") {
    return new Promise(resolve => {
      response.sendFile(opened.path, error => {
        if (error && !response.headersSent) {
          response.status(error.statusCode === 404 ? 404 : 500)
            .json({ error: fallbackMessage });
        } else if (error && response.headersSent) {
          response.destroy(error);
        }
        resolve();
      });
    });
  }

  try {
    await pipeline(opened.body, response);
  } catch (error) {
    if (!response.headersSent) {
      response.status(statusForProofError(error, runtime)).json({ error: fallbackMessage });
    } else {
      response.destroy(error);
    }
  }
}

function registerPrivateProofDownloadRoutes(app, { pool, runtime }) {
  if (!app || typeof app.get !== "function") throw new TypeError("An Express app is required");
  if (!pool || typeof pool.query !== "function") throw new TypeError("A database pool is required");
  if (!runtime || typeof runtime.openReference !== "function") {
    throw new TypeError("A proof storage runtime is required");
  }

  for (const route of ROUTES) {
    app.get(route.path, async (request, response) => {
      try {
        const id = Number(request.params.id);
        if (!Number.isSafeInteger(id) || id < 1) {
          return response.status(400).json({
            error: route.table === "orders" ? "Invalid order ID" : "Invalid deposit ID"
          });
        }

        let result;
        if (request.session?.admin) {
          result = await pool.query(
            "SELECT proof_file FROM " + route.table + " WHERE id=$1",
            [id]
          );
        } else if (request.session?.customerId) {
          result = await pool.query(
            "SELECT proof_file FROM " + route.table + " WHERE id=$1 AND customer_id=$2",
            [id, request.session.customerId]
          );
        } else {
          return response.status(401).json({ error: "Login လုပ်ပါ။" });
        }

        if (!result.rowCount || !result.rows[0]?.proof_file) {
          return response.status(404).json({ error: "Screenshot မတွေ့ပါ။" });
        }
        await sendPrivateProof(
          response, runtime, result.rows[0].proof_file, route.table, id, route.label
        );
      } catch (error) {
        if (!response.headersSent) {
          response.status(statusForProofError(error, runtime))
            .json({ error: "Screenshot load failed" });
        } else {
          response.destroy(error);
        }
      }
    });
  }
}

module.exports = {
  registerPrivateProofDownloadRoutes,
  sendPrivateProof,
  statusForProofError
};
