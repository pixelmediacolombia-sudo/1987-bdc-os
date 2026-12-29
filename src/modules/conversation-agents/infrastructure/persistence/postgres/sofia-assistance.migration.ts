import type { Pool } from "pg";
import { quotePostgresIdentifier } from "@/infrastructure/database/postgres-identifier";

export async function ensureSofiaAssistance(pool: Pool, runtimeRole = "bdc"): Promise<void> {
  await pool.query(`CREATE TABLE IF NOT EXISTS public.conversation_assistance (
    tenant_id uuid NOT NULL REFERENCES public.tenants(dealer_id) ON DELETE CASCADE,
    conversation_id uuid NOT NULL REFERENCES public.conversations(id) ON DELETE CASCADE,
    mode text NOT NULL CHECK(mode IN ('assisted','human')),
    revision integer NOT NULL DEFAULT 1 CHECK(revision>0),
    changed_by uuid NOT NULL REFERENCES public.app_users(id), changed_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(tenant_id,conversation_id)
  );
  ALTER TABLE public.conversation_assistance ENABLE ROW LEVEL SECURITY;
  ALTER TABLE public.conversation_assistance FORCE ROW LEVEL SECURITY;
  DROP POLICY IF EXISTS tenant_isolation ON public.conversation_assistance;
  CREATE POLICY tenant_isolation ON public.conversation_assistance
    USING(tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid)
    WITH CHECK(tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid);
  GRANT SELECT,INSERT,UPDATE,DELETE ON public.conversation_assistance TO ${quotePostgresIdentifier(runtimeRole)};`);
}
