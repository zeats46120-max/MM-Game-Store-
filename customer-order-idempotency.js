"use strict";

const crypto = require("node:crypto");

function validateOrderIdempotencyKey(value) {
  return typeof value === "string" && /^[A-Za-z0-9._:-]{16,100}$/.test(value);
}

function createOrderRequestHash({ gameId, packageId, playerId, serverId }) {
  const payload = JSON.stringify({
    gameId: Number(gameId),
    packageId: Number(packageId),
    playerId: typeof playerId === "string" ? playerId.trim() : "",
    serverId: typeof serverId === "string" && serverId.trim() ? serverId.trim() : null
  });
  return crypto.createHash("sha256").update(payload).digest("hex");
}

module.exports = { validateOrderIdempotencyKey, createOrderRequestHash };
