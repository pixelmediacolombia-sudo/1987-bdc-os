import type { Pool } from "pg";
import { quotePostgresIdentifier } from "@/infrastructure/database/postgres-identifier";

// PO-M03 comparison ledger. No delivery worker reads this table.
export async function ensureCommercialSignalLedger(pool: Pool, runtimeRole = "bdc"): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS public.commercial_signal_ledger (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id UUID NOT NULL REFERENCES public.tenants(dealer_id) ON DELETE CASCADE,
      opportunity_id UUID NOT NULL REFERENCES public.opportunities(id) ON DELETE CASCADE,
      contact_id UUID NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
      source_message_id UUID REFERENCES public.messages(id) ON DELETE SET NULL,
      touchpoint_id UUID REFERENCES public.marketing_touchpoints(id) ON DELETE SET NULL,
      event_name TEXT NOT NULL DEFAULT 'LeadSubmitted' CHECK (event_name='LeadSubmitted'),
      status TEXT NOT NULL CHECK (status IN ('excluded','pending','compared','sent','confirmed','failed')),
      reason_code TEXT NOT NULL,
      rule_version TEXT NOT NULL,
      qualification_revision INT,
      compared_by UUID REFERENCES public.app_users(id) ON DELETE SET NULL,
      compared_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT commercial_signal_one_per_opportunity UNIQUE (tenant_id,opportunity_id,event_name)
    );
    CREATE INDEX IF NOT EXISTS commercial_signal_dealer_status_idx
      ON public.commercial_signal_ledger (tenant_id,status,compared_at DESC);
    CREATE OR REPLACE FUNCTION public.validate_commercial_signal_scope()
    RETURNS TRIGGER LANGUAGE plpgsql SET search_path=pg_catalog,public AS $signal$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM public.opportunities o
        WHERE o.id=NEW.opportunity_id AND o.tenant_id=NEW.tenant_id AND o.contact_id=NEW.contact_id)
        OR (NEW.source_message_id IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM public.messages m JOIN public.conversations cv
            ON cv.id=m.conversation_id AND cv.tenant_id=m.tenant_id
          WHERE m.id=NEW.source_message_id AND m.tenant_id=NEW.tenant_id
            AND cv.contact_id=NEW.contact_id AND m.direction='inbound'))
        OR (NEW.touchpoint_id IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM public.marketing_touchpoints tp
          WHERE tp.id=NEW.touchpoint_id AND tp.tenant_id=NEW.tenant_id
            AND tp.contact_id=NEW.contact_id AND tp.message_id=NEW.source_message_id)) THEN
        RAISE EXCEPTION 'Commercial signal is outside the tenant opportunity source'
          USING ERRCODE='23514';
      END IF;
      RETURN NEW;
    END;
    $signal$;
    DROP TRIGGER IF EXISTS commercial_signal_validate_scope ON public.commercial_signal_ledger;
    CREATE TRIGGER commercial_signal_validate_scope BEFORE INSERT OR UPDATE ON public.commercial_signal_ledger
      FOR EACH ROW EXECUTE FUNCTION public.validate_commercial_signal_scope();
    ALTER TABLE public.commercial_signal_ledger ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.commercial_signal_ledger FORCE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS commercial_signal_tenant_scope ON public.commercial_signal_ledger;
    CREATE POLICY commercial_signal_tenant_scope ON public.commercial_signal_ledger FOR ALL TO PUBLIC
      USING (tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid)
      WITH CHECK (tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid);
    GRANT SELECT,INSERT,UPDATE ON public.commercial_signal_ledger TO ${quotePostgresIdentifier(runtimeRole)};
  `);
}
