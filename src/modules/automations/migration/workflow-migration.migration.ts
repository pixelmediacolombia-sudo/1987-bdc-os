import type { Pool } from "pg";
import { quotePostgresIdentifier } from "@/infrastructure/database/postgres-identifier";

export async function ensureWorkflowMigrations(pool: Pool, runtimeRole = "bdc") {
  await pool.query(`CREATE TABLE IF NOT EXISTS public.workflow_migration_items(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),tenant_id uuid NOT NULL REFERENCES public.tenants(dealer_id) ON DELETE CASCADE,
 location_id text NOT NULL,location_name text NOT NULL,source_id text NOT NULL,source_revision text NOT NULL,source_status text NOT NULL,
 source_definition jsonb NOT NULL,source_checksum text NOT NULL,kind text NOT NULL DEFAULT 'qa' CHECK(kind='qa'),
 workflow_id uuid REFERENCES public.automation_workflows(id),revision int NOT NULL DEFAULT 1,
 owner text NOT NULL DEFAULT 'ghl' CHECK(owner IN('ghl','hgs','paused')),approved_revision int,validation jsonb,
 created_by uuid NOT NULL REFERENCES public.app_users(id),updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(tenant_id,id),UNIQUE(tenant_id,location_id,source_id),UNIQUE(tenant_id,workflow_id));
 CREATE TABLE IF NOT EXISTS public.workflow_migration_history(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),tenant_id uuid NOT NULL,item_id uuid NOT NULL,
 action text NOT NULL,item_revision int NOT NULL,actor_id uuid NOT NULL REFERENCES public.app_users(id),snapshot jsonb NOT NULL,
 request_key uuid,request_hash text,created_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(tenant_id,item_id) REFERENCES public.workflow_migration_items(tenant_id,id) ON DELETE CASCADE,
 UNIQUE(tenant_id,request_key));
 CREATE INDEX IF NOT EXISTS workflow_migration_history_item_idx ON public.workflow_migration_history(tenant_id,item_id,created_at DESC);
 ALTER TABLE public.workflow_migration_items ENABLE ROW LEVEL SECURITY;ALTER TABLE public.workflow_migration_items FORCE ROW LEVEL SECURITY;
 ALTER TABLE public.workflow_migration_history ENABLE ROW LEVEL SECURITY;ALTER TABLE public.workflow_migration_history FORCE ROW LEVEL SECURITY;
 DROP POLICY IF EXISTS tenant_isolation ON public.workflow_migration_items;CREATE POLICY tenant_isolation ON public.workflow_migration_items USING(tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid) WITH CHECK(tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid);
 DROP POLICY IF EXISTS tenant_isolation ON public.workflow_migration_history;CREATE POLICY tenant_isolation ON public.workflow_migration_history USING(tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid) WITH CHECK(tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid);
 GRANT SELECT,INSERT,UPDATE ON public.workflow_migration_items TO ${quotePostgresIdentifier(runtimeRole)};
 GRANT SELECT,INSERT ON public.workflow_migration_history TO ${quotePostgresIdentifier(runtimeRole)};`);
}
