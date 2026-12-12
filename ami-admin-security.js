"use strict";

/**
 * Fail-closed authorization for the future AMI Admin read-only API.
 *
 * This guard is intentionally separate from the broad store-admin guard.
 * It is not mounted on any route by this foundation commit.
 */
function createAmiAdminGuard({ enabled = false, allowedUsernames = [] } = {}) {
  const isEnabled = enabled === true;
  const allowlist = new Set(
    Array.isArray(allowedUsernames)
      ? allowedUsernames.filter(
          value => typeof value === "string" && value.trim().length > 0
        )
      : []
  );

  return function amiAdminGuard(req, res, next) {
    if (!isEnabled) {
      return res.status(404).json({ error: "AMI Admin interface is unavailable" });
    }

    if (!req.session || req.session.admin !== true) {
      return res.status(401).json({ error: "Admin login required" });
    }

    const username = req.session.adminUsername;
    if (typeof username !== "string" || !allowlist.has(username)) {
      return res.status(403).json({ error: "AMI Admin access is not permitted" });
    }

    return next();
  };
}

/**
 * Build the guard from explicit environment configuration.
 * AMI_ADMIN_ENABLED must be exactly "true".
 * AMI_ADMIN_USERNAMES is a comma-separated exact-match allowlist.
 */
function createAmiAdminGuardFromEnv(env = process.env) {
  const allowedUsernames = env && typeof env.AMI_ADMIN_USERNAMES === "string"
    ? env.AMI_ADMIN_USERNAMES.split(",").map(value => value.trim()).filter(Boolean)
    : [];
  const enabled = Boolean(
    env &&
    env.AMI_ADMIN_ENABLED === "true" &&
    allowedUsernames.length > 0
  );

  return createAmiAdminGuard({ enabled, allowedUsernames });
}

module.exports = { createAmiAdminGuard, createAmiAdminGuardFromEnv };