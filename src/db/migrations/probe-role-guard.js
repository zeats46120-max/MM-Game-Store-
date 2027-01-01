"use strict";

const {
  resolveRegisteredPostconditions,
  POSTCONDITION_QUERY_REGISTRY
} = require("./registered-postconditions");
const { executePostconditions } = require("./postconditions");

const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/;
const SYSTEM_SCHEMA = value => value.startsWith("pg_") || value === "information_schema";
const STARTUP_DATA_RELATIONS = Object.freeze([
  "store_settings",
  "supplier_providers",
  "wallet_payment_settings",
  "packages",
  "games",
  "game_topup_settings"
]);

const PROBE_ROLE_AUDIT_SQL = [
  "SELECT pg_catalog.pg_backend_pid() AS backend_pid, pg_catalog.current_schema()::text AS current_schema, session_user::text AS session_user, current_user::text AS current_user,",
  "r.rolname, r.rolcanlogin, r.rolsuper, r.rolcreatedb, r.rolcreaterole,",
  "r.rolreplication, r.rolbypassrls, r.rolinherit, r.rolconfig IS NULL AS config_clean,",
  "pg_catalog.pg_has_role(session_user, r.oid, 'SET') AS executor_can_set,",
  "pg_catalog.has_schema_privilege(r.oid, $1, 'USAGE') AS schema_usage,",
  "pg_catalog.has_schema_privilege(r.oid, $1, 'CREATE') AS schema_create,",
  "pg_catalog.has_database_privilege(r.oid, current_database(), 'CREATE') AS database_create,",
  "EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members AS m WHERE m.member = r.oid) AS has_role_memberships,",
  "EXISTS (SELECT 1 FROM pg_catalog.pg_namespace AS n WHERE n.nspname = $1 AND n.nspowner = r.oid) AS owns_schema,",
  "EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relowner = r.oid) AS owns_relations,",
  "EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace WHERE n.nspname = $1 AND p.proowner = r.oid) AS owns_functions,",
  "EXISTS (SELECT 1 FROM pg_catalog.pg_type AS t JOIN pg_catalog.pg_namespace AS n ON n.oid = t.typnamespace WHERE n.nspname = $1 AND t.typowner = r.oid) AS owns_types,",
  "EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p WHERE p.prosecdef AND pg_catalog.has_function_privilege(r.oid, p.oid, 'EXECUTE')) AS executable_security_definer,",
  "EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relrowsecurity) AS rls_enabled,",
  "EXISTS (SELECT 1 FROM pg_catalog.pg_class AS t WHERE t.relnamespace = pg_catalog.pg_my_temp_schema() AND t.relname = ANY($3::text[])) AS temp_name_collision",
  "FROM pg_catalog.pg_roles AS r WHERE r.rolname = $2"
].join(" ");

const PROBE_RELATION_PRIVILEGE_SQL = [
  "WITH RECURSIVE target_relations AS (",
  "SELECT c.oid, c.relname FROM pg_catalog.pg_class AS c",
  "JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace",
  "WHERE n.nspname = $1 AND c.relname = ANY($3::text[])",
  "UNION",
  "SELECT child.oid, child.relname FROM pg_catalog.pg_inherits AS inh",
  "JOIN target_relations AS parent ON parent.oid = inh.inhparent",
  "JOIN pg_catalog.pg_class AS child ON child.oid = inh.inhrelid",
  ")",
  "SELECT n.nspname AS relation_schema, c.relname, c.relkind, c.relpersistence,",
  "c.relowner = r.oid AS is_owner, c.relrowsecurity AS rls_enabled,",
  "c.relforcerowsecurity AS rls_forced,",
  "pg_catalog.has_table_privilege(r.oid, c.oid, 'SELECT') AS can_select,",
  "pg_catalog.has_table_privilege(r.oid, c.oid, 'INSERT') AS can_insert,",
  "pg_catalog.has_table_privilege(r.oid, c.oid, 'UPDATE') AS can_update,",
  "pg_catalog.has_table_privilege(r.oid, c.oid, 'DELETE') AS can_delete,",
  "pg_catalog.has_table_privilege(r.oid, c.oid, 'TRUNCATE') AS can_truncate,",
  "pg_catalog.has_table_privilege(r.oid, c.oid, 'REFERENCES') AS can_reference,",
  "pg_catalog.has_table_privilege(r.oid, c.oid, 'TRIGGER') AS can_trigger",
  "FROM target_relations AS tr",
  "JOIN pg_catalog.pg_class AS c ON c.oid = tr.oid",
  "JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace",
  "JOIN pg_catalog.pg_roles AS r ON r.rolname = $2",
  "WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')",
  "ORDER BY n.nspname, c.relname"
].join(" ");

function validateProbeRoleOptions(options) {
  const schema = options?.schema;
  const probeRole = options?.probeRole;
  if (typeof schema !== "string" || !IDENTIFIER.test(schema) || SYSTEM_SCHEMA(schema) ||
      typeof probeRole !== "string" || !IDENTIFIER.test(probeRole) ||
      SYSTEM_SCHEMA(probeRole)) {
    throw new TypeError("A safe explicit target schema and non-system probe role are required");
  }
  return Object.freeze({ schema, probeRole });
}

function requiredRelations(probes, schema) {
  const resolved = resolveRegisteredPostconditions(probes);
  const names = new Set();
  for (const probe of resolved) {
    const params = probe.params;
    if (params[0] !== schema) {
      throw new TypeError("REGISTERED_PROBE_SCHEMA_MISMATCH");
    }
    if (probe.query === POSTCONDITION_QUERY_REGISTRY["startup-data-invariants-v1"].query) {
      // The fixed startup invariant query depends on this complete source-owned set.
      for (const name of STARTUP_DATA_RELATIONS) names.add(name);
    } else if (params.length > 1 && typeof params[1] === "string") {
      names.add(params[1]);
    }
  }
  return Object.freeze([...names].sort());
}

function assertRoleAudit(row, schema, probeRole) {
  const expected = row &&
    Number.isInteger(row.backend_pid) &&
    row.session_user === row.current_user &&
    row.current_schema === schema &&
    row.rolname === probeRole &&
    row.rolcanlogin === false &&
    row.rolsuper === false &&
    row.rolcreatedb === false &&
    row.rolcreaterole === false &&
    row.rolreplication === false &&
    row.rolbypassrls === false &&
    row.rolinherit === false &&
    row.config_clean === true &&
    row.executor_can_set === true &&
    row.schema_usage === true &&
    row.schema_create === false &&
    row.database_create === false &&
    row.has_role_memberships === false &&
    row.owns_schema === false &&
    row.owns_relations === false &&
    row.owns_functions === false &&
    row.owns_types === false &&
    row.executable_security_definer === false &&
    row.rls_enabled === false &&
    row.temp_name_collision === false;
  if (!expected) {
    throw new Error("POSTCONDITION_PROBE_ROLE_PRIVILEGE_BOUNDARY_FAILED");
  }
  return Object.freeze({ sessionUser: row.session_user, backendPid: row.backend_pid });
}

function assertRelationPrivileges(rows, relationNames, schema) {
  if (!Array.isArray(rows) || rows.length < relationNames.length) {
    throw new Error("POSTCONDITION_PROBE_RELATION_PRIVILEGES_INCOMPLETE");
  }
  const byName = new Map(rows.map(row => [row.relname, row]));
  if (byName.size !== rows.length || relationNames.some(name => !byName.has(name))) {
    throw new Error("POSTCONDITION_PROBE_RELATION_PRIVILEGES_INCOMPLETE");
  }
  for (const row of rows) {
    if (row.relation_schema !== schema || !["r", "p"].includes(row.relkind) ||
        !["p", "u"].includes(row.relpersistence) || row.is_owner !== false ||
        row.rls_enabled !== false || row.rls_forced !== false || row.can_select !== true ||
        row.can_insert !== false || row.can_update !== false || row.can_delete !== false ||
        row.can_truncate !== false || row.can_reference !== false || row.can_trigger !== false) {
      throw new Error("POSTCONDITION_PROBE_RELATION_PRIVILEGE_BOUNDARY_FAILED");
    }
  }
}

async function executeRegisteredPostconditionsAsRole(client, probes, options) {
  if (!client || typeof client.query !== "function" || typeof client.release !== "function") {
    throw new TypeError("A checked-out PostgreSQL client with query() and release() is required");
  }
  const { schema, probeRole } = validateProbeRoleOptions(options);
  const relationNames = requiredRelations(probes, schema);
  const roleResult = await client.query(PROBE_ROLE_AUDIT_SQL, [schema, probeRole, relationNames]);
  if (!Array.isArray(roleResult.rows) || roleResult.rows.length !== 1) {
    throw new Error("POSTCONDITION_PROBE_ROLE_NOT_FOUND_OR_AMBIGUOUS");
  }
  const executor = assertRoleAudit(roleResult.rows[0], schema, probeRole);
  const relationResult = await client.query(
    PROBE_RELATION_PRIVILEGE_SQL,
    [schema, probeRole, relationNames]
  );
  assertRelationPrivileges(relationResult.rows, relationNames, schema);

  const quotedRole = '"' + probeRole + '"';
  let switched = false;
  let primaryError = null;
  try {
    await client.query("SET LOCAL ROLE " + quotedRole);
    switched = true;
    await client.query('SET LOCAL search_path TO "' + schema + '", pg_temp');
    const switchedIdentity = await client.query(
      "SELECT pg_catalog.pg_backend_pid() AS backend_pid, pg_catalog.current_schema()::text AS current_schema, session_user::text AS session_user, current_user::text AS current_user"
    );
    if (switchedIdentity.rows?.length !== 1 ||
        switchedIdentity.rows[0].current_schema !== schema ||
        switchedIdentity.rows[0].session_user !== executor.sessionUser ||
        switchedIdentity.rows[0].current_user !== probeRole ||
        switchedIdentity.rows[0].backend_pid !== executor.backendPid) {
      throw new Error("POSTCONDITION_PROBE_ROLE_SWITCH_IDENTITY_FAILED");
    }
    return await executePostconditions(client, resolveRegisteredPostconditions(probes));
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    if (switched) {
      try {
        await client.query("RESET ROLE");
        await client.query('SET LOCAL search_path TO "' + schema + '", pg_temp');
        const restoredIdentity = await client.query(
          "SELECT pg_catalog.pg_backend_pid() AS backend_pid, pg_catalog.current_schema()::text AS current_schema, session_user::text AS session_user, current_user::text AS current_user"
        );
        if (restoredIdentity.rows?.length !== 1 ||
            restoredIdentity.rows[0].current_schema !== schema ||
            restoredIdentity.rows[0].session_user !== executor.sessionUser ||
            restoredIdentity.rows[0].current_user !== executor.sessionUser ||
            restoredIdentity.rows[0].backend_pid !== executor.backendPid) {
          throw new Error("POSTCONDITION_PROBE_ROLE_RESET_IDENTITY_FAILED");
        }
      } catch (resetError) {
        if (primaryError) {
          throw new AggregateError(
            [primaryError, resetError],
            "Registered postcondition failed and probe role reset could not be confirmed"
          );
        }
        throw resetError;
      }
    }
  }
}

module.exports = Object.freeze({
  PROBE_ROLE_AUDIT_SQL,
  PROBE_RELATION_PRIVILEGE_SQL,
  validateProbeRoleOptions,
  requiredRelations,
  executeRegisteredPostconditionsAsRole
});
