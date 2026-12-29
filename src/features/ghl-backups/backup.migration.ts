import { ensureGhlImportTables } from "./import.migration";
import { ensureOperationMigrations } from "../operation-migrations/operation-migration";
import type { Pool } from "pg";
import { quotePostgresIdentifier } from "@/infrastructure/database/postgres-identifier";

export async function ensureGhlBackupTables(pool: Pool, runtimeRole = "bdc"): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS public.ghl_backup_sources (
      tenant_id UUID PRIMARY KEY REFERENCES public.tenants(dealer_id) ON DELETE CASCADE,
      location_id TEXT NOT NULL UNIQUE, location_name TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS public.ghl_backups (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id UUID NOT NULL REFERENCES public.tenants(dealer_id) ON DELETE CASCADE,
      location_id TEXT NOT NULL, location_name TEXT NOT NULL, captured_at TIMESTAMPTZ NOT NULL, checksum TEXT NOT NULL,
      bundle JSONB NOT NULL, inventory JSONB NOT NULL, created_by UUID NOT NULL REFERENCES public.app_users(id), created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (tenant_id,checksum), UNIQUE (tenant_id,id)
    );
    CREATE TABLE IF NOT EXISTS public.ghl_backup_restore_checks (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id UUID NOT NULL, backup_id UUID NOT NULL UNIQUE,
      checksum TEXT NOT NULL, restored_bundle JSONB NOT NULL, checked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      FOREIGN KEY (tenant_id,backup_id) REFERENCES public.ghl_backups(tenant_id,id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS ghl_backups_tenant_created ON public.ghl_backups (tenant_id,created_at DESC,id);
  `);
  for (const table of ["ghl_backup_sources", "ghl_backups", "ghl_backup_restore_checks"])
    await pool.query(`
    ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS ${table}_tenant ON public.${table};
    CREATE POLICY ${table}_tenant ON public.${table} FOR ALL TO PUBLIC
      USING (tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid)
      WITH CHECK (tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid);
    GRANT SELECT,INSERT ON public.${table} TO ${quotePostgresIdentifier(runtimeRole)};
  `);
  await ensureGhlImportTables(pool, runtimeRole);
  await ensureOperationMigrations(pool, runtimeRole);
}
