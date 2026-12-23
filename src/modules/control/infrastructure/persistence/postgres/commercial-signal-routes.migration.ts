import type { Pool } from "pg";
import { quotePostgresIdentifier } from "@/infrastructure/database/postgres-identifier";

// A route remains staged until provider validation and a later approved cutover.
// The direct worker checks delivery_enabled; the database currently forbids true.
export async function ensureCommercialSignalRoutes(pool: Pool, runtimeRole = "bdc"): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS public.commercial_signal_routes (
      tenant_id UUID NOT NULL REFERENCES public.tenants(dealer_id) ON DELETE CASCADE,
      channel TEXT NOT NULL CHECK (channel IN ('whatsapp','messenger','instagram')),
      event_name TEXT NOT NULL DEFAULT 'LeadSubmitted' CHECK (event_name='LeadSubmitted'),
      selected_emitter TEXT NOT NULL CHECK (selected_emitter IN ('ghl','hgs_direct')),
      delivery_enabled BOOLEAN NOT NULL DEFAULT false CHECK (delivery_enabled=false),
      version INT NOT NULL DEFAULT 1 CHECK (version>0),
      changed_by UUID REFERENCES public.app_users(id) ON DELETE SET NULL,
      changed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (tenant_id,channel,event_name)
    );
    ALTER TABLE public.commercial_signal_routes ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.commercial_signal_routes FORCE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS commercial_signal_routes_tenant ON public.commercial_signal_routes;
    CREATE POLICY commercial_signal_routes_tenant ON public.commercial_signal_routes FOR ALL TO PUBLIC
      USING (tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid)
      WITH CHECK (tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid);
    GRANT SELECT,INSERT,UPDATE ON public.commercial_signal_routes TO ${quotePostgresIdentifier(runtimeRole)};
    ALTER TABLE public.commercial_signal_ledger
      ADD COLUMN IF NOT EXISTS channel TEXT,
      ADD COLUMN IF NOT EXISTS emitter TEXT,
      ADD COLUMN IF NOT EXISTS route_version INT,
      ADD COLUMN IF NOT EXISTS provider_ack_id TEXT,
      ADD COLUMN IF NOT EXISTS delivery_error TEXT,
      ADD COLUMN IF NOT EXISTS payload_snapshot JSONB,
      ADD COLUMN IF NOT EXISTS dataset_id_snapshot TEXT,
      ADD COLUMN IF NOT EXISTS delivery_attempts INT NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      ADD COLUMN IF NOT EXISTS claim_token UUID,
      ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMPTZ;
    CREATE INDEX IF NOT EXISTS commercial_signal_direct_claim_idx
      ON public.commercial_signal_ledger (tenant_id,channel,status,next_attempt_at);
  `);
}
