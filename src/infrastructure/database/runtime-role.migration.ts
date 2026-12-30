import { protectPilotHistory } from "@/features/pilot-rehearsals/pilot-migration";
import { protectCaptureHistory } from "@/features/capture-migrations/capture-migration";
import type { Pool } from "pg";
import { quotePostgresIdentifier } from "@/infrastructure/database/postgres-identifier";

export function buildRuntimeRolePrivilegesSql(runtimeRole = "bdc"): string {
  const role = quotePostgresIdentifier(runtimeRole);
  return `
GRANT USAGE ON SCHEMA public TO ${role};
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role};
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO ${role};
`;
}

export const RUNTIME_ROLE_PRIVILEGES_SQL = buildRuntimeRolePrivilegesSql();

export async function ensureRuntimeRolePrivileges(pool: Pool, runtimeRole = "bdc"): Promise<void> {
  const role = quotePostgresIdentifier(runtimeRole);
  const databaseResult = await pool.query<{ name: string }>("SELECT current_database() AS name");
  const databaseName = databaseResult.rows[0]?.name;
  if (!databaseName) throw new Error("Could not determine the current PostgreSQL database");
  await pool.query(`GRANT CONNECT ON DATABASE ${quotePostgresIdentifier(databaseName)} TO ${role}`);
  await pool.query(buildRuntimeRolePrivilegesSql(runtimeRole));
  if (
    (await pool.query("SELECT to_regclass('public.pilot_qa_runs') AS relation")).rows[0]?.relation
  ) {
    await protectPilotHistory(pool, runtimeRole);
  }
  if (
    (await pool.query("SELECT to_regclass('public.ghl_capture_batches') AS relation")).rows[0]
      ?.relation
  ) {
    await protectCaptureHistory(pool, runtimeRole);
  }
  const runtimeRoleLiteral = `'${runtimeRole.replace(/'/g, "''")}'`;
  await pool.query(`
    DO $route_privileges$
    DECLARE relation_name text;
    BEGIN
      FOREACH relation_name IN ARRAY ARRAY[
        'meta_messaging_routes',
        'tenant_location_routes',
        'tenant_processing_routes'
      ] LOOP
        IF to_regclass(format('public.%I', relation_name)) IS NOT NULL THEN
          EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', relation_name, ${runtimeRoleLiteral});
        END IF;
      END LOOP;
      FOREACH relation_name IN ARRAY ARRAY[
        'commercial_signal_reconciliations',
        'commercial_signal_route_history'
      ] LOOP
        IF to_regclass(format('public.%I', relation_name)) IS NOT NULL THEN
          EXECUTE format('REVOKE UPDATE, DELETE, TRUNCATE ON TABLE public.%I FROM %I', relation_name, ${runtimeRoleLiteral});
        END IF;
      END LOOP;
      IF to_regclass('public.commercial_signal_reconciliations_revision_seq') IS NOT NULL THEN
        EXECUTE format('REVOKE UPDATE ON SEQUENCE public.commercial_signal_reconciliations_revision_seq FROM %I', ${runtimeRoleLiteral});
      END IF;
    END;
    $route_privileges$;
  `);
}
