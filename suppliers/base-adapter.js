"use strict";

const crypto = require("node:crypto");

const DEFAULT_WEBHOOK_TOLERANCE_SECONDS = 300;

function sha256Hex(input) {
  return crypto.createHash("sha256").update(input || "").digest("hex");
}

function hmacSha256Hex(secret, payload) {
  return crypto.createHmac("sha256", String(secret || "")).update(payload || "").digest("hex");
}

function timingSafeEqualHex(expectedHex, suppliedHex) {
  const a = String(expectedHex || "").trim().toLowerCase();
  const b = String(suppliedHex || "").trim().toLowerCase();
  if (!a || !b || a.length !== b.length || !/^[0-9a-f]+$/.test(a) || !/^[0-9a-f]+$/.test(b)) {
    return false;
  }
  return crypto.timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
}

function getHeader(headers, name) {
  if (!headers || typeof headers !== "object") return "";
  const target = String(name || "").toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (String(k).toLowerCase() === target) {
      return Array.isArray(v) ? String(v[0] || "") : String(v || "");
    }
  }
  return "";
}

function assertWebhookTimestamp(timestampHeader, { nowSeconds = Math.floor(Date.now() / 1000), toleranceSeconds = DEFAULT_WEBHOOK_TOLERANCE_SECONDS } = {}) {
  const ts = Number(String(timestampHeader || "").trim());
  if (!Number.isSafeInteger(ts) || ts <= 0) {
    return { ok: false, reason: "missing_or_invalid_timestamp" };
  }
  if (Math.abs(nowSeconds - ts) > toleranceSeconds) {
    return { ok: false, reason: "timestamp_out_of_window" };
  }
  return { ok: true, timestamp: ts };
}

/**
 * Normalizes supplier-specific order statuses into MM Game Store's
 * supplier_orders status state machine:
 *   Pending | Submitted | Processing | Completed | Failed | Unknown
 *
 * CRITICAL SAFETY RULE:
 * Partial deliveries, manual reviews, timeouts, and unrecognized statuses
 * MUST ALWAYS map to "Unknown" — NEVER "Completed".
 */
function normalizeSupplierOrderStatus(rawStatus) {
  const s = String(rawStatus || "").trim().toLowerCase();
  if (["completed", "delivered", "success", "succeeded"].includes(s)) return "Completed";
  if (["failed", "rejected", "cancelled", "canceled", "not_delivered", "refunded", "error"].includes(s)) return "Failed";
  if (["submitted", "accepted", "created"].includes(s)) return "Submitted";
  if (["processing", "pending", "queued", "in_progress"].includes(s)) return "Processing";
  // partial, partially_completed, partially_delivered, review, timeout, unknown -> Unknown
  return "Unknown";
}

function isLiveOrdersEnabled(env = process.env) {
  return String(env.SUPPLIER_LIVE_ORDERS_ENABLED || "").trim().toLowerCase() === "true";
}

/**
 * MM Game Store canonical pricing formula (MUST NOT CHANGE):
 * Supplier USD × (1 + 3.5/100) × 6000 MMK, rounded to nearest 10 MMK.
 */
function calculateStoreMmkPrice(supplierCostUsd, { usdMmkRate = 6000, profitMarginPercent = 3.5 } = {}) {
  const cost = Number(supplierCostUsd);
  if (!Number.isFinite(cost) || cost <= 0) {
    throw new Error("Supplier USD cost must be a positive finite number");
  }
  const raw = cost * Number(usdMmkRate) * (1 + Number(profitMarginPercent) / 100);
  return Math.round(raw / 10) * 10;
}

module.exports = {
  DEFAULT_WEBHOOK_TOLERANCE_SECONDS,
  sha256Hex,
  hmacSha256Hex,
  timingSafeEqualHex,
  getHeader,
  assertWebhookTimestamp,
  normalizeSupplierOrderStatus,
  isLiveOrdersEnabled,
  calculateStoreMmkPrice
};
