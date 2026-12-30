import type { Pool } from "pg";

export const NOTIFICATIONS_SQL = `
CREATE TABLE IF NOT EXISTS public.crm_notifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenants(dealer_id) ON DELETE CASCADE,
  recipient_user_id UUID NOT NULL REFERENCES public.app_users(id) ON DELETE CASCADE,
  title TEXT NOT NULL CHECK (length(trim(title)) BETWEEN 2 AND 120),
  body TEXT NOT NULL CHECK (length(trim(body)) BETWEEN 1 AND 1000),
  automation_reference_id TEXT NOT NULL CHECK (length(automation_reference_id) BETWEEN 1 AND 180),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  read_at TIMESTAMPTZ,
  CONSTRAINT crm_notifications_tenant_id_uq UNIQUE (tenant_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS crm_notifications_automation_reference_uq
  ON public.crm_notifications (tenant_id, automation_reference_id);
CREATE INDEX IF NOT EXISTS crm_notifications_user_unread_idx
  ON public.crm_notifications (recipient_user_id, created_at DESC) WHERE read_at IS NULL;
CREATE INDEX IF NOT EXISTS crm_notifications_tenant_user_created_idx
  ON public.crm_notifications (tenant_id, recipient_user_id, created_at DESC);
ALTER TABLE public.crm_notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.crm_notifications FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS crm_notifications_tenant_isolation ON public.crm_notifications;
CREATE POLICY crm_notifications_tenant_isolation ON public.crm_notifications FOR ALL TO PUBLIC
  USING (tenant_id = NULLIF(current_setting('app.tenant_id',true),'')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id',true),'')::uuid);
DROP POLICY IF EXISTS crm_notifications_recipient_read ON public.crm_notifications;
CREATE POLICY crm_notifications_recipient_read ON public.crm_notifications FOR SELECT TO PUBLIC
  USING (recipient_user_id = NULLIF(current_setting('app.user_id',true),'')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON public.crm_notifications TO bdc;
`;

export async function ensureNotificationsTable(pool: Pool): Promise<void> {
  await pool.query(NOTIFICATIONS_SQL);
}
