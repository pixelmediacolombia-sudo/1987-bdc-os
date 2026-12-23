import type { Pool } from "pg";
import { quotePostgresIdentifier } from "@/infrastructure/database/postgres-identifier";

export async function ensureInventoryDemandTables(pool: Pool, runtimeRole = "bdc"): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS public.inventory_demand (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id UUID NOT NULL REFERENCES public.tenants(dealer_id) ON DELETE CASCADE,
      contact_id UUID NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
      conversation_id UUID NOT NULL REFERENCES public.conversations(id) ON DELETE CASCADE,
      requested_model TEXT NOT NULL,
      model_key TEXT NOT NULL,
      budget_cents BIGINT NOT NULL CHECK (budget_cents>0),
      condition TEXT CHECK (condition IN ('new','used')),
      outcome TEXT NOT NULL CHECK (outcome IN ('no_match','alternative_proposed')),
      sold_at_search BOOLEAN NOT NULL DEFAULT false,
      first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (tenant_id,contact_id,model_key)
    );
    CREATE INDEX IF NOT EXISTS inventory_demand_tenant_model_idx
      ON public.inventory_demand (tenant_id,model_key,last_seen_at DESC);
    ALTER TABLE public.inventory_demand ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.inventory_demand FORCE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS inventory_demand_tenant ON public.inventory_demand;
    CREATE POLICY inventory_demand_tenant ON public.inventory_demand FOR ALL TO PUBLIC
      USING (tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid)
      WITH CHECK (tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid);
    GRANT SELECT,INSERT,UPDATE ON public.inventory_demand TO ${quotePostgresIdentifier(runtimeRole)};
  `);
}
