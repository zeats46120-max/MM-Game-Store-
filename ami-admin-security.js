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

module.exports = { createAmiAdminGuard };
