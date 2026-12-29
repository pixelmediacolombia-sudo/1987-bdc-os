import type { Pool } from "pg";

export const CREATE_WEBHOOKS_TABLE_SQL = `
-- Rename existing provider IDs in place so contact/conversation history survives.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='contacts' AND column_name='ghl_contact_id')
     AND NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='contacts' AND column_name='provider_contact_id') THEN
    ALTER TABLE public.contacts RENAME COLUMN ghl_contact_id TO provider_contact_id;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='conversations' AND column_name='ghl_conversation_id')
     AND NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='conversations' AND column_name='provider_conversation_id') THEN
    ALTER TABLE public.conversations RENAME COLUMN ghl_conversation_id TO provider_conversation_id;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='raw_webhooks' AND column_name='location_id')
     AND NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='raw_webhooks' AND column_name='account_id') THEN
    ALTER TABLE public.raw_webhooks RENAME COLUMN location_id TO account_id;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.raw_webhooks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenants(dealer_id) ON DELETE CASCADE,
  external_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  account_id TEXT NOT NULL,
  signature TEXT NOT NULL,
  payload JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'received'
    CHECK (status IN ('received', 'policy_pending', 'policy_applied', 'suppression_applied', 'processed', 'failed')),
  suppression_required BOOLEAN NOT NULL DEFAULT false,
  stage_claim TEXT,
  stage_claimed_at TIMESTAMPTZ,
  error_message TEXT,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  processed_at TIMESTAMPTZ,
  CONSTRAINT raw_webhooks_tenant_external_uq UNIQUE (tenant_id, external_id)
);

-- CRM contact records may receive a human-confirmed name after webhook ingestion.
ALTER TABLE public.contacts ADD COLUMN IF NOT EXISTS display_name TEXT;

ALTER TABLE public.raw_webhooks
  ADD COLUMN IF NOT EXISTS suppression_required BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE public.raw_webhooks
  ADD COLUMN IF NOT EXISTS stage_claim TEXT;

ALTER TABLE public.raw_webhooks
  ADD COLUMN IF NOT EXISTS stage_claimed_at TIMESTAMPTZ;

ALTER TABLE public.raw_webhooks
  DROP CONSTRAINT IF EXISTS raw_webhooks_status_check;

ALTER TABLE public.raw_webhooks
  ADD CONSTRAINT raw_webhooks_status_check
  CHECK (status IN ('received', 'policy_pending', 'policy_applied', 'suppression_applied', 'processed', 'failed'));

CREATE INDEX IF NOT EXISTS raw_webhooks_tenant_received_idx
  ON public.raw_webhooks (tenant_id, received_at DESC);

CREATE INDEX IF NOT EXISTS raw_webhooks_account_idx
  ON public.raw_webhooks (account_id, received_at DESC);

CREATE TABLE IF NOT EXISTS public.outbound_message_registry (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenants(dealer_id) ON DELETE CASCADE,
  contact_id TEXT NOT NULL,
  semantic_hash TEXT NOT NULL,
  attempt_id UUID NOT NULL DEFAULT gen_random_uuid(),
  provider_message_id TEXT,
  content TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'reserved'
    CHECK (status IN ('reserved', 'sent', 'failed', 'expired', 'uncertain')),
  uncertainty_reason TEXT,
  correlation_id TEXT,
  uncertainty_detected_at TIMESTAMPTZ,
  reconciliation_attempts INT NOT NULL DEFAULT 0,
  last_reconciliation_result TEXT,
  last_reconciliation_error TEXT,
  last_provider_status TEXT,
  resolution TEXT,
  resolved_by TEXT,
  resolved_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (now() + interval '5 minutes'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT outbound_registry_attempt_uq UNIQUE (tenant_id, attempt_id)
);

-- Migrate installations created before outbound attempts became first-class.
ALTER TABLE public.outbound_message_registry
  DROP CONSTRAINT IF EXISTS outbound_registry_semantic_uq;

ALTER TABLE public.outbound_message_registry
  ADD COLUMN IF NOT EXISTS attempt_id UUID;
UPDATE public.outbound_message_registry
   SET attempt_id = gen_random_uuid()
 WHERE attempt_id IS NULL;
ALTER TABLE public.outbound_message_registry
  ALTER COLUMN attempt_id SET DEFAULT gen_random_uuid(),
  ALTER COLUMN attempt_id SET NOT NULL;

ALTER TABLE public.outbound_message_registry
  ADD COLUMN IF NOT EXISTS status TEXT;
UPDATE public.outbound_message_registry
   SET status = CASE WHEN provider_message_id IS NULL THEN 'reserved' ELSE 'sent' END
 WHERE status IS NULL;
ALTER TABLE public.outbound_message_registry
  ALTER COLUMN status SET DEFAULT 'reserved',
  ALTER COLUMN status SET NOT NULL;

ALTER TABLE public.outbound_message_registry
  ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;
ALTER TABLE public.outbound_message_registry
  ADD COLUMN IF NOT EXISTS uncertainty_reason TEXT,
  ADD COLUMN IF NOT EXISTS correlation_id TEXT,
  ADD COLUMN IF NOT EXISTS uncertainty_detected_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS reconciliation_attempts INT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_reconciliation_result TEXT,
  ADD COLUMN IF NOT EXISTS last_reconciliation_error TEXT,
  ADD COLUMN IF NOT EXISTS last_provider_status TEXT,
  ADD COLUMN IF NOT EXISTS resolution TEXT,
  ADD COLUMN IF NOT EXISTS resolved_by TEXT,
  ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();
UPDATE public.outbound_message_registry
   SET expires_at = created_at + interval '5 minutes'
 WHERE expires_at IS NULL;
ALTER TABLE public.outbound_message_registry
  ALTER COLUMN expires_at SET DEFAULT (now() + interval '5 minutes'),
  ALTER COLUMN expires_at SET NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'outbound_registry_attempt_uq'
       AND conrelid = 'public.outbound_message_registry'::regclass
  ) THEN
    ALTER TABLE public.outbound_message_registry
      ADD CONSTRAINT outbound_registry_attempt_uq UNIQUE (tenant_id, attempt_id);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'outbound_registry_status_check'
       AND conrelid = 'public.outbound_message_registry'::regclass
  ) THEN
    ALTER TABLE public.outbound_message_registry
      ADD CONSTRAINT outbound_registry_status_check
      CHECK (status IN ('reserved', 'sent', 'failed', 'expired', 'uncertain'));
  END IF;
END $$;

ALTER TABLE public.outbound_message_registry
  DROP CONSTRAINT IF EXISTS outbound_message_registry_status_check;
ALTER TABLE public.outbound_message_registry
  DROP CONSTRAINT IF EXISTS outbound_registry_status_check;
ALTER TABLE public.outbound_message_registry
  ADD CONSTRAINT outbound_registry_status_check
  CHECK (status IN ('reserved', 'sent', 'failed', 'expired', 'uncertain'));

ALTER TABLE public.outbound_message_registry
  DROP CONSTRAINT IF EXISTS outbound_registry_resolution_check;
ALTER TABLE public.outbound_message_registry
  ADD CONSTRAINT outbound_registry_resolution_check
  CHECK (resolution IS NULL OR resolution IN ('confirmed', 'not_found', 'cancelled'));

CREATE INDEX IF NOT EXISTS outbound_registry_provider_idx
  ON public.outbound_message_registry (tenant_id, contact_id, provider_message_id);

CREATE INDEX IF NOT EXISTS outbound_registry_reservation_idx
  ON public.outbound_message_registry (tenant_id, contact_id, status, expires_at);

ALTER TABLE public.outbound_message_registry ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.outbound_message_registry FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS outbound_registry_tenant_isolation ON public.outbound_message_registry;
CREATE POLICY outbound_registry_tenant_isolation ON public.outbound_message_registry
  AS PERMISSIVE
  FOR ALL
  TO PUBLIC
  USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), '')::uuid))
  WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), '')::uuid));

ALTER TABLE public.raw_webhooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.raw_webhooks FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS raw_webhooks_isolation ON public.raw_webhooks;
CREATE POLICY raw_webhooks_isolation ON public.raw_webhooks
  AS PERMISSIVE
  FOR ALL
  TO PUBLIC
  USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), '')::uuid))
  WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), '')::uuid));

-- Disable obsolete external-CRM tenant routing while preserving its historical table.
DROP TRIGGER IF EXISTS tenants_sync_location_route ON public.tenants;
DROP FUNCTION IF EXISTS public.sync_tenant_location_route();
DROP FUNCTION IF EXISTS public.resolve_ghl_tenant_id(TEXT);
`;

export async function ensureWebhookTables(pool: Pool): Promise<void> {
  await pool.query("BEGIN");
  try {
    await pool.query(CREATE_WEBHOOKS_TABLE_SQL);
    await pool.query(
      "ALTER TABLE public.contacts ADD COLUMN IF NOT EXISTS tags TEXT[] NOT NULL DEFAULT '{}'::text[]",
    );
    await pool.query("COMMIT");
  } catch (error) {
    await pool.query("ROLLBACK");
    throw error;
  }
}
