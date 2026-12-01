import type { Pool } from "pg";

export const CRM_INBOUND_WEBHOOKS_SQL = `
CREATE TABLE IF NOT EXISTS public.crm_inbound_webhook_settings (
  tenant_id UUID PRIMARY KEY REFERENCES public.tenants(dealer_id) ON DELETE CASCADE,
  enabled BOOLEAN NOT NULL DEFAULT false,
  token_hash CHAR(64),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
GRANT SELECT, INSERT, UPDATE, DELETE ON public.crm_inbound_webhook_settings TO bdc;
ALTER TABLE public.crm_inbound_webhook_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.crm_inbound_webhook_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS crm_inbound_webhook_settings_isolation ON public.crm_inbound_webhook_settings;
CREATE POLICY crm_inbound_webhook_settings_isolation ON public.crm_inbound_webhook_settings
  FOR ALL TO PUBLIC USING (tenant_id = NULLIF(current_setting('app.tenant_id',true),'')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id',true),'')::uuid);

CREATE TABLE IF NOT EXISTS public.crm_inbound_webhook_requests (
  tenant_id UUID NOT NULL REFERENCES public.tenants(dealer_id) ON DELETE CASCADE,
  idempotency_key VARCHAR(160) NOT NULL,
  request_hash CHAR(64) NOT NULL,
  contact_id UUID NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('created','updated')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,idempotency_key)
);
GRANT SELECT, INSERT, UPDATE, DELETE ON public.crm_inbound_webhook_requests TO bdc;
ALTER TABLE public.crm_inbound_webhook_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.crm_inbound_webhook_requests FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS crm_inbound_webhook_requests_isolation ON public.crm_inbound_webhook_requests;
CREATE POLICY crm_inbound_webhook_requests_isolation ON public.crm_inbound_webhook_requests
  FOR ALL TO PUBLIC USING (tenant_id = NULLIF(current_setting('app.tenant_id',true),'')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id',true),'')::uuid);
CREATE INDEX IF NOT EXISTS crm_inbound_webhook_requests_created_idx ON public.crm_inbound_webhook_requests (tenant_id,created_at);
`;

export async function ensureCrmInboundWebhookTables(pool: Pool): Promise<void> {
  await pool.query(CRM_INBOUND_WEBHOOKS_SQL);
}
