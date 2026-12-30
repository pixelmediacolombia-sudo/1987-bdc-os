import type { Pool } from "pg";
import { quotePostgresIdentifier } from "@/infrastructure/database/postgres-identifier";

export async function ensureCommercialSignalReconciliation(pool: Pool, runtimeRole = "bdc") {
  const role = quotePostgresIdentifier(runtimeRole);
  await pool.query(`
    ALTER TABLE public.commercial_signal_ledger ADD COLUMN IF NOT EXISTS delivery_review_required BOOLEAN NOT NULL DEFAULT false;
    ALTER TABLE public.capi_events ADD COLUMN IF NOT EXISTS delivery_review_required BOOLEAN NOT NULL DEFAULT false;
    CREATE TABLE IF NOT EXISTS public.commercial_signal_reconciliations (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      revision BIGINT GENERATED ALWAYS AS IDENTITY,
      tenant_id UUID NOT NULL REFERENCES public.tenants(dealer_id) ON DELETE CASCADE,
      source TEXT NOT NULL CHECK (source IN ('commercial','legacy')),
      event_record_id UUID NOT NULL,
      event_id TEXT NOT NULL,
      channel TEXT CHECK (channel IN ('whatsapp','messenger','instagram')),
      emitter TEXT CHECK (emitter IN ('ghl','hgs_direct')),
      outcome TEXT NOT NULL CHECK (outcome IN ('hold','delivered','not_delivered')),
      evidence_kind TEXT NOT NULL CHECK (evidence_kind IN ('manual_hold','qa_local','ledger_receipt','reviewed_not_delivered')),
      reference TEXT NOT NULL CHECK (length(trim(reference)) BETWEEN 5 AND 300),
      note TEXT NOT NULL CHECK (length(trim(note)) BETWEEN 10 AND 1000),
      snapshot_fingerprint TEXT NOT NULL CHECK (snapshot_fingerprint ~ '^[a-f0-9]{64}$'),
      actor_user_id UUID REFERENCES public.app_users(id) ON DELETE SET NULL,
      actor_name TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS commercial_reconciliation_record_idx
      ON public.commercial_signal_reconciliations (tenant_id,source,event_record_id,revision DESC);
    CREATE TABLE IF NOT EXISTS public.commercial_signal_route_history (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id UUID NOT NULL REFERENCES public.tenants(dealer_id) ON DELETE CASCADE,
      channel TEXT NOT NULL CHECK (channel IN ('whatsapp','messenger','instagram')),
      event_name TEXT NOT NULL DEFAULT 'LeadSubmitted' CHECK (event_name='LeadSubmitted'),
      action TEXT NOT NULL CHECK (action IN ('stage','rollback')),
      previous_emitter TEXT CHECK (previous_emitter IN ('ghl','hgs_direct')),
      selected_emitter TEXT CHECK (selected_emitter IN ('ghl','hgs_direct')),
      version INT NOT NULL CHECK (version>0),
      reverts_history_id UUID REFERENCES public.commercial_signal_route_history(id),
      actor_user_id UUID REFERENCES public.app_users(id) ON DELETE SET NULL,
      actor_name TEXT NOT NULL,
      note TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (tenant_id,channel,event_name,version),
      UNIQUE (reverts_history_id)
    );
    ALTER TABLE public.commercial_signal_reconciliations ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.commercial_signal_reconciliations FORCE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS commercial_reconciliation_scope ON public.commercial_signal_reconciliations;
    CREATE POLICY commercial_reconciliation_scope ON public.commercial_signal_reconciliations
      USING (tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid)
      WITH CHECK (tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid);
    ALTER TABLE public.commercial_signal_route_history ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.commercial_signal_route_history FORCE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS commercial_route_history_scope ON public.commercial_signal_route_history;
    CREATE POLICY commercial_route_history_scope ON public.commercial_signal_route_history
      USING (tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid)
      WITH CHECK (tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid);
    REVOKE ALL ON public.commercial_signal_reconciliations,public.commercial_signal_route_history FROM ${role};
    GRANT SELECT,INSERT ON public.commercial_signal_reconciliations,public.commercial_signal_route_history TO ${role};
    GRANT USAGE,SELECT ON SEQUENCE public.commercial_signal_reconciliations_revision_seq TO ${role};
  `);
}
