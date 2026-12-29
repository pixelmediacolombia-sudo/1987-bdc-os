import type { Pool } from "pg";
import { quotePostgresIdentifier } from "@/infrastructure/database/postgres-identifier";

const AUTOMATION_WEBHOOK_DELIVERIES_SQL_TEMPLATE = `
CREATE TABLE IF NOT EXISTS public.automation_webhook_deliveries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenants(dealer_id) ON DELETE CASCADE,
  event_id UUID NOT NULL,
  event_type TEXT NOT NULL,
  event_snapshot JSONB NOT NULL CHECK (jsonb_typeof(event_snapshot) = 'object'),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processing','sent','failed')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 6),
  available_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  lock_token UUID,
  locked_at TIMESTAMPTZ,
  response_status INTEGER,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  delivered_at TIMESTAMPTZ,
  CONSTRAINT automation_webhook_deliveries_event_uq UNIQUE (tenant_id,event_id),
  CONSTRAINT automation_webhook_deliveries_event_fk FOREIGN KEY (tenant_id,event_id)
    REFERENCES public.automation_event_outbox(tenant_id,id) ON DELETE CASCADE
);
ALTER TABLE public.automation_webhook_deliveries DROP CONSTRAINT IF EXISTS automation_webhook_deliveries_attempts_check;
ALTER TABLE public.automation_webhook_deliveries ADD CONSTRAINT automation_webhook_deliveries_attempts_check
  CHECK (attempts BETWEEN 0 AND 6);
ALTER TABLE public.automation_webhook_deliveries DROP CONSTRAINT IF EXISTS automation_webhook_deliveries_status_check;
ALTER TABLE public.automation_webhook_deliveries ADD CONSTRAINT automation_webhook_deliveries_status_check
  CHECK (status IN ('pending','processing','sent','failed','suppressed'));
CREATE INDEX IF NOT EXISTS automation_webhook_deliveries_pending_idx
  ON public.automation_webhook_deliveries(available_at,created_at,id) WHERE status='pending';
CREATE INDEX IF NOT EXISTS automation_webhook_deliveries_open_tenant_idx
  ON public.automation_webhook_deliveries(tenant_id) WHERE status IN ('pending','processing');
CREATE INDEX IF NOT EXISTS automation_webhook_deliveries_tenant_created_idx
  ON public.automation_webhook_deliveries(tenant_id,created_at DESC,id DESC);
GRANT SELECT,INSERT,UPDATE,DELETE ON public.automation_webhook_deliveries TO bdc;
ALTER TABLE public.automation_webhook_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.automation_webhook_deliveries FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS automation_webhook_deliveries_isolation ON public.automation_webhook_deliveries;
CREATE POLICY automation_webhook_deliveries_isolation ON public.automation_webhook_deliveries FOR ALL TO PUBLIC
  USING (tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid)
  WITH CHECK (tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid);

CREATE TABLE IF NOT EXISTS public.automation_webhook_settings (
  tenant_id UUID PRIMARY KEY REFERENCES public.tenants(dealer_id) ON DELETE CASCADE,
  enabled BOOLEAN NOT NULL DEFAULT false,
  receiver_url TEXT NOT NULL DEFAULT 'http://webhook-receiver:3031/events',
  encrypted_signing_secret TEXT,
  event_types TEXT[] NOT NULL DEFAULT ARRAY['contact.created','contact.updated','message.received']::text[],
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT automation_webhook_settings_local_receiver_check
    CHECK (receiver_url ~ '^http://(webhook-receiver|127[.]0[.]0[.]1|localhost):[0-9]{1,5}(/[^?#]*)?$'),
  CONSTRAINT automation_webhook_settings_event_types_check
    CHECK (event_types <@ ARRAY['contact.created','contact.updated','message.received','message.sent','conversation.assigned','conversation.status_changed','opportunity.created','opportunity.stage_changed','opportunity.assigned','opportunity.archived','opportunity.restored','opportunity.next_action_changed','appointment.created','appointment.updated','appointment.status_changed','appointment.rescheduled']::text[])
);
GRANT SELECT,INSERT,UPDATE,DELETE ON public.automation_webhook_settings TO bdc;
ALTER TABLE public.automation_webhook_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.automation_webhook_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS automation_webhook_settings_isolation ON public.automation_webhook_settings;
CREATE POLICY automation_webhook_settings_isolation ON public.automation_webhook_settings FOR ALL TO PUBLIC
  USING (tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid)
  WITH CHECK (tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid);

CREATE OR REPLACE FUNCTION public.list_automation_webhook_tenant_ids()
RETURNS SETOF UUID LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
  SELECT DISTINCT tenant_id FROM public.automation_webhook_deliveries WHERE status IN ('pending','processing')
$$;
REVOKE ALL ON FUNCTION public.list_automation_webhook_tenant_ids() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.list_automation_webhook_tenant_ids() TO __RUNTIME_ROLE__;

CREATE OR REPLACE FUNCTION public.claim_automation_webhook_deliveries(p_tenant_id UUID,p_limit INTEGER,p_lease_seconds INTEGER)
RETURNS SETOF public.automation_webhook_deliveries LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE v_limit INTEGER := LEAST(GREATEST(COALESCE(p_limit,1),1),20); v_lease INTEGER := LEAST(GREATEST(COALESCE(p_lease_seconds,120),30),900);
BEGIN
  IF p_tenant_id IS DISTINCT FROM NULLIF(current_setting('app.tenant_id',true),'')::uuid THEN RAISE EXCEPTION 'tenant scope mismatch' USING ERRCODE='42501'; END IF;
  UPDATE public.automation_webhook_deliveries SET status=CASE WHEN attempts>=6 THEN 'failed' ELSE 'pending' END,
    available_at=CASE WHEN attempts>=6 THEN available_at ELSE now()+make_interval(secs=>LEAST(300,power(2,LEAST(attempts,8))::integer)) END,
    lock_token=NULL,locked_at=NULL,updated_at=now(),
    last_error=COALESCE(last_error,'El lease de entrega venció; se programó un reintento idempotente.')
   WHERE tenant_id=p_tenant_id AND status='processing' AND locked_at < now()-make_interval(secs=>v_lease);
  RETURN QUERY WITH candidates AS (
    SELECT id FROM public.automation_webhook_deliveries WHERE tenant_id=p_tenant_id AND status='pending'
      AND available_at<=now() AND attempts<6 ORDER BY available_at,created_at,id FOR UPDATE SKIP LOCKED LIMIT v_limit
  ) UPDATE public.automation_webhook_deliveries d SET status='processing',attempts=d.attempts+1,
      locked_at=now(),lock_token=gen_random_uuid(),updated_at=now()
      FROM candidates c WHERE d.tenant_id=p_tenant_id AND d.id=c.id RETURNING d.*;
END;
$$;
REVOKE ALL ON FUNCTION public.claim_automation_webhook_deliveries(UUID,INTEGER,INTEGER) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.claim_automation_webhook_deliveries(UUID,INTEGER,INTEGER) TO __RUNTIME_ROLE__;
`;

export function buildAutomationWebhookDeliveriesSql(runtimeRole = "bdc"): string {
  return AUTOMATION_WEBHOOK_DELIVERIES_SQL_TEMPLATE.replaceAll(
    "__RUNTIME_ROLE__",
    quotePostgresIdentifier(runtimeRole),
  );
}

export const AUTOMATION_WEBHOOK_DELIVERIES_SQL = buildAutomationWebhookDeliveriesSql();

export async function ensureAutomationWebhookDeliveries(
  pool: Pool,
  runtimeRole = "bdc",
): Promise<void> {
  await pool.query(buildAutomationWebhookDeliveriesSql(runtimeRole));
}
