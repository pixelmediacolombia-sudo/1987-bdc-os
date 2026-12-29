import type { Pool } from "pg";
import { quotePostgresIdentifier } from "@/infrastructure/database/postgres-identifier";

export async function ensureCommercialQualification(
  pool: Pool,
  runtimeRole = "bdc",
): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS public.commercial_qualification (
      tenant_id UUID NOT NULL REFERENCES public.tenants(dealer_id) ON DELETE CASCADE,
      contact_id UUID NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
      status TEXT NOT NULL CHECK (status IN ('unclassified','high_potential','ready_to_advance','not_potential')),
      reason_code TEXT NOT NULL,
      rule_version TEXT NOT NULL,
      policy_version TEXT NOT NULL,
      source_message_id UUID NOT NULL REFERENCES public.messages(id) ON DELETE RESTRICT,
      specific_request TEXT NOT NULL DEFAULT '',
      purchase_window TEXT NOT NULL CHECK (purchase_window IN ('this_week','this_month','later','unknown')),
      intent_confirmed BOOLEAN NOT NULL DEFAULT false,
      contact_reachable BOOLEAN NOT NULL DEFAULT false,
      bdc_reviewed_by UUID REFERENCES public.app_users(id) ON DELETE SET NULL,
      bdc_reviewed_at TIMESTAMPTZ,
      rejection_reason TEXT,
      revision INT NOT NULL DEFAULT 1 CHECK (revision > 0),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (tenant_id, contact_id)
    );
    CREATE TABLE IF NOT EXISTS public.commercial_qualification_history (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id UUID NOT NULL REFERENCES public.tenants(dealer_id) ON DELETE CASCADE,
      contact_id UUID NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
      revision INT NOT NULL CHECK (revision > 0),
      status TEXT NOT NULL,
      reason_code TEXT NOT NULL,
      rule_version TEXT NOT NULL,
      policy_version TEXT NOT NULL,
      source_message_id UUID NOT NULL REFERENCES public.messages(id) ON DELETE RESTRICT,
      specific_request TEXT NOT NULL,
      purchase_window TEXT NOT NULL,
      intent_confirmed BOOLEAN NOT NULL,
      contact_reachable BOOLEAN NOT NULL,
      bdc_reviewed_by UUID REFERENCES public.app_users(id) ON DELETE SET NULL,
      rejection_reason TEXT,
      actor_user_id UUID REFERENCES public.app_users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (tenant_id, contact_id, revision)
    );
    CREATE INDEX IF NOT EXISTS commercial_qualification_status_idx
      ON public.commercial_qualification (tenant_id, status, updated_at DESC);
    CREATE OR REPLACE FUNCTION public.validate_commercial_qualification_scope()
    RETURNS TRIGGER LANGUAGE plpgsql SET search_path = pg_catalog, public AS $commercial$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM public.contacts c WHERE c.tenant_id=NEW.tenant_id AND c.id=NEW.contact_id)
         OR NOT EXISTS (
           SELECT 1 FROM public.messages m
           JOIN public.conversations cv ON cv.id=m.conversation_id AND cv.tenant_id=m.tenant_id
           WHERE m.id=NEW.source_message_id AND m.tenant_id=NEW.tenant_id
             AND cv.contact_id=NEW.contact_id AND m.direction='inbound'
         ) THEN
        RAISE EXCEPTION 'Commercial qualification source is outside the tenant contact conversation'
          USING ERRCODE = '23514';
      END IF;
      RETURN NEW;
    END;
    $commercial$;
    DROP TRIGGER IF EXISTS commercial_qualification_validate_scope ON public.commercial_qualification;
    CREATE TRIGGER commercial_qualification_validate_scope BEFORE INSERT OR UPDATE ON public.commercial_qualification
      FOR EACH ROW EXECUTE FUNCTION public.validate_commercial_qualification_scope();
    DROP TRIGGER IF EXISTS commercial_qualification_history_validate_scope ON public.commercial_qualification_history;
    CREATE TRIGGER commercial_qualification_history_validate_scope BEFORE INSERT ON public.commercial_qualification_history
      FOR EACH ROW EXECUTE FUNCTION public.validate_commercial_qualification_scope();
    ALTER TABLE public.commercial_qualification ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.commercial_qualification FORCE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS commercial_qualification_scope ON public.commercial_qualification;
    CREATE POLICY commercial_qualification_scope ON public.commercial_qualification FOR ALL TO PUBLIC
      USING (tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid)
      WITH CHECK (tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid);
    ALTER TABLE public.commercial_qualification_history ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.commercial_qualification_history FORCE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS commercial_qualification_history_read ON public.commercial_qualification_history;
    CREATE POLICY commercial_qualification_history_read ON public.commercial_qualification_history FOR SELECT TO PUBLIC
      USING (tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid);
    DROP POLICY IF EXISTS commercial_qualification_history_insert ON public.commercial_qualification_history;
    CREATE POLICY commercial_qualification_history_insert ON public.commercial_qualification_history FOR INSERT TO PUBLIC
      WITH CHECK (tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid);
    GRANT SELECT, INSERT, UPDATE ON public.commercial_qualification TO ${quotePostgresIdentifier(runtimeRole)};
    GRANT SELECT, INSERT ON public.commercial_qualification_history TO ${quotePostgresIdentifier(runtimeRole)};
  `);
}
