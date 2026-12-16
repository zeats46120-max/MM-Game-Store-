"use strict";

const { createPacketupAdapter } = require("./packetup-adapter");
const { createHexzAdapter } = require("./hexz-adapter");

function normalizeCode(code) {
  return String(code || "").trim().toUpperCase();
}

function createSupplierRegistry({ env = process.env, fetchImpl = globalThis.fetch, allowHttpLocalhost = false } = {}) {
  const adapters = new Map();
  const packetup = createPacketupAdapter({ env, fetchImpl, allowHttpLocalhost });
  const hexz = createHexzAdapter({ env, fetchImpl, allowHttpLocalhost });

  adapters.set("PACKETUP", packetup);
  adapters.set("HEXZ", hexz);

  return {
    getAdapter(providerCode) {
      return adapters.get(normalizeCode(providerCode)) || null;
    },
    hasAdapter(providerCode) {
      return adapters.has(normalizeCode(providerCode));
    },
    listRuntimeInfo() {
      return [...adapters.values()].map(a => a.getRuntimeInfo());
    }
  };
}

module.exports = {
  createSupplierRegistry
};
