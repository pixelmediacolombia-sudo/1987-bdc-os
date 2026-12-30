import type { Pool } from "pg";
import { quotePostgresIdentifier } from "@/infrastructure/database/postgres-identifier";

export async function ensureMarketingAttribution(pool: Pool, runtimeRole = "bdc"): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS public.marketing_touchpoints (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id UUID NOT NULL REFERENCES public.tenants(dealer_id) ON DELETE CASCADE,
      contact_id UUID NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
      conversation_id UUID NOT NULL REFERENCES public.conversations(id) ON DELETE CASCADE,
      message_id UUID NOT NULL REFERENCES public.messages(id) ON DELETE CASCADE,
      provider_message_id TEXT NOT NULL,
      channel TEXT NOT NULL,
      provenance TEXT NOT NULL DEFAULT 'meta_referral',
      ctwa_clid TEXT,
      ad_id TEXT,
      campaign_id TEXT,
      occurred_at TIMESTAMPTZ,
      recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT marketing_touchpoint_has_source CHECK
        (ctwa_clid IS NOT NULL OR ad_id IS NOT NULL OR campaign_id IS NOT NULL),
      CONSTRAINT marketing_touchpoint_message_uq UNIQUE (tenant_id, message_id),
      CONSTRAINT marketing_touchpoint_provider_uq UNIQUE (tenant_id, channel, provider_message_id)
    );
    ALTER TABLE public.marketing_touchpoints
      ADD COLUMN IF NOT EXISTS advertised_vehicle_vin TEXT,
      ADD COLUMN IF NOT EXISTS advertised_vehicle_reference TEXT,
      ADD COLUMN IF NOT EXISTS advertised_vehicle_evidence_kind TEXT;
    CREATE INDEX IF NOT EXISTS marketing_touchpoints_contact_order_idx
      ON public.marketing_touchpoints (tenant_id, contact_id, recorded_at, id);
    CREATE OR REPLACE FUNCTION public.validate_marketing_touchpoint_scope()
    RETURNS TRIGGER LANGUAGE plpgsql SET search_path = pg_catalog, public AS $touchpoint$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM public.contacts c
        JOIN public.conversations cv ON cv.contact_id=c.id AND cv.tenant_id=c.tenant_id
        JOIN public.messages m ON m.conversation_id=cv.id AND m.tenant_id=cv.tenant_id
        WHERE c.tenant_id=NEW.tenant_id AND c.id=NEW.contact_id
          AND cv.id=NEW.conversation_id AND m.id=NEW.message_id
          AND m.direction='inbound' AND m.external_id=NEW.provider_message_id
      ) THEN
        RAISE EXCEPTION 'Marketing touchpoint source is outside the tenant contact conversation'
          USING ERRCODE = '23514';
      END IF;
      RETURN NEW;
    END;
    $touchpoint$;
    DROP TRIGGER IF EXISTS marketing_touchpoints_validate_scope ON public.marketing_touchpoints;
    CREATE TRIGGER marketing_touchpoints_validate_scope BEFORE INSERT ON public.marketing_touchpoints
      FOR EACH ROW EXECUTE FUNCTION public.validate_marketing_touchpoint_scope();
    ALTER TABLE public.marketing_touchpoints ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.marketing_touchpoints FORCE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS marketing_touchpoints_read ON public.marketing_touchpoints;
    CREATE POLICY marketing_touchpoints_read ON public.marketing_touchpoints
      FOR SELECT TO PUBLIC
      USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
    DROP POLICY IF EXISTS marketing_touchpoints_insert ON public.marketing_touchpoints;
    CREATE POLICY marketing_touchpoints_insert ON public.marketing_touchpoints
      FOR INSERT TO PUBLIC
      WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

    ALTER TABLE public.capi_events
      ADD COLUMN IF NOT EXISTS source_message_id UUID REFERENCES public.messages(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS touchpoint_id UUID REFERENCES public.marketing_touchpoints(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS attribution_status TEXT NOT NULL DEFAULT 'legacy_unverified',
      ADD COLUMN IF NOT EXISTS attribution_review_reason TEXT,
      ADD COLUMN IF NOT EXISTS attribution_review_note TEXT,
      ADD COLUMN IF NOT EXISTS attribution_reviewed_by UUID REFERENCES public.app_users(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS attribution_reviewed_at TIMESTAMPTZ;
    ALTER TABLE public.capi_events DROP CONSTRAINT IF EXISTS capi_events_status_check;
    ALTER TABLE public.capi_events ADD CONSTRAINT capi_events_status_check
      CHECK (status IN ('pending', 'sent', 'failed', 'abandoned', 'skipped_no_attribution', 'needs_attribution_review'));
    CREATE INDEX IF NOT EXISTS capi_events_attribution_review_idx
      ON public.capi_events (dealer_id, created_at) WHERE status='needs_attribution_review';
    GRANT SELECT, INSERT ON public.marketing_touchpoints TO ${quotePostgresIdentifier(runtimeRole)};
  `);
}
