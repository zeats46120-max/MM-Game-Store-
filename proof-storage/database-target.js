"use strict";

function sameDatabaseTarget(left, right) {
  if (!left || !right) return false;
  try {
    const a = new URL(left);
    const b = new URL(right);
    const protocol = value => value === "postgresql:" ? "postgres:" : value;
    const port = value => value.port || "5432";
    const database = value => decodeURIComponent(value.pathname.split("/").filter(Boolean).join("/"));
    return protocol(a.protocol) === protocol(b.protocol) &&
      a.hostname.toLowerCase() === b.hostname.toLowerCase() &&
      port(a) === port(b) &&
      database(a) === database(b);
  } catch (_) {
    return String(left) === String(right);
  }
}

module.exports = { sameDatabaseTarget };
