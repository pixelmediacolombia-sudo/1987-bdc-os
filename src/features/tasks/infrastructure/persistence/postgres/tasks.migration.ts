import type { Pool } from "pg";

export const TASKS_SQL = `
CREATE TABLE IF NOT EXISTS public.crm_tasks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenants(dealer_id) ON DELETE CASCADE,
  contact_id UUID REFERENCES public.contacts(id) ON DELETE SET NULL,
  source_entity_type TEXT NOT NULL CHECK (source_entity_type IN ('contact','conversation','opportunity','appointment')),
  source_entity_id UUID NOT NULL,
  title TEXT NOT NULL CHECK (length(trim(title)) BETWEEN 2 AND 160),
  description TEXT CHECK (description IS NULL OR length(description) <= 1000),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','in_progress','completed','cancelled')),
  assigned_user_id UUID REFERENCES public.app_users(id) ON DELETE SET NULL,
  due_at TIMESTAMPTZ,
  automation_reference_id TEXT,
  created_by_user_id UUID REFERENCES public.app_users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ,
  CONSTRAINT crm_tasks_automation_reference_check CHECK (automation_reference_id IS NULL OR length(automation_reference_id) BETWEEN 1 AND 180)
);
CREATE UNIQUE INDEX IF NOT EXISTS crm_tasks_automation_reference_uq ON public.crm_tasks (tenant_id,automation_reference_id) WHERE automation_reference_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS crm_tasks_tenant_status_due_idx ON public.crm_tasks (tenant_id,status,due_at NULLS LAST,created_at DESC);
CREATE INDEX IF NOT EXISTS crm_tasks_tenant_contact_idx ON public.crm_tasks (tenant_id,contact_id,created_at DESC) WHERE contact_id IS NOT NULL;
ALTER TABLE public.crm_tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.crm_tasks FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS crm_tasks_isolation ON public.crm_tasks;
CREATE POLICY crm_tasks_isolation ON public.crm_tasks FOR ALL TO PUBLIC
  USING (tenant_id=(NULLIF(current_setting('app.tenant_id',true),'')::uuid))
  WITH CHECK (tenant_id=(NULLIF(current_setting('app.tenant_id',true),'')::uuid));
GRANT SELECT,INSERT,UPDATE,DELETE ON public.crm_tasks TO bdc;
`;

export async function ensureTasksTable(pool: Pool): Promise<void> {
  await pool.query(TASKS_SQL);
}
