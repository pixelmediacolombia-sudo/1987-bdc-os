import type { Pool } from "pg";
import { quotePostgresIdentifier } from "@/infrastructure/database/postgres-identifier";

export const APPOINTMENTS_SQL = `
ALTER TABLE public.tenants ALTER COLUMN timezone SET DEFAULT 'America/New_York';
CREATE TABLE IF NOT EXISTS public.appointment_availability (
  tenant_id UUID NOT NULL REFERENCES public.tenants(dealer_id) ON DELETE CASCADE,
  weekday SMALLINT NOT NULL CHECK (weekday BETWEEN 0 AND 6),
  is_available BOOLEAN NOT NULL DEFAULT false,
  opens_at TIME,
  closes_at TIME,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, weekday),
  CHECK ((is_available AND opens_at IS NOT NULL AND closes_at IS NOT NULL AND opens_at < closes_at) OR (NOT is_available))
);
CREATE TABLE IF NOT EXISTS public.appointments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenants(dealer_id) ON DELETE CASCADE,
  contact_id UUID REFERENCES public.contacts(id) ON DELETE SET NULL,
  opportunity_id UUID REFERENCES public.opportunities(id) ON DELETE SET NULL,
  assigned_user_id UUID REFERENCES public.app_users(id) ON DELETE SET NULL,
  title TEXT NOT NULL CHECK (length(trim(title)) BETWEEN 2 AND 120),
  starts_at TIMESTAMPTZ NOT NULL,
  ends_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled','confirmed','cancelled','completed','no_show')),
  location TEXT,
  notes TEXT,
  reminder_minutes SMALLINT CHECK (reminder_minutes IN (0,15,30,60)),
  reminder_at TIMESTAMPTZ,
  created_by_user_id UUID REFERENCES public.app_users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at)
);
ALTER TABLE public.appointments ADD COLUMN IF NOT EXISTS vehicle_vin TEXT;
CREATE TABLE IF NOT EXISTS public.appointment_evidence (
  appointment_id UUID PRIMARY KEY REFERENCES public.appointments(id) ON DELETE CASCADE,
  tenant_id UUID NOT NULL REFERENCES public.tenants(dealer_id) ON DELETE CASCADE,
  arrival_at TIMESTAMPTZ,
  arrival_source TEXT,
  arrival_reference TEXT,
  sale_at TIMESTAMPTZ,
  sale_source TEXT,
  sale_folio TEXT,
  recorded_by_user_id UUID REFERENCES public.app_users(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((arrival_at IS NULL AND arrival_source IS NULL) OR (arrival_at IS NOT NULL AND arrival_source IS NOT NULL)),
  CHECK ((sale_at IS NULL AND sale_source IS NULL AND sale_folio IS NULL) OR (sale_at IS NOT NULL AND sale_source IS NOT NULL AND sale_folio IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS appointment_evidence_sale_folio_idx ON public.appointment_evidence (tenant_id,sale_folio) WHERE sale_folio IS NOT NULL;
CREATE INDEX IF NOT EXISTS appointments_schedule_tenant_start_idx ON public.appointments (tenant_id, starts_at, id);
CREATE INDEX IF NOT EXISTS appointments_schedule_tenant_assignee_start_idx ON public.appointments (tenant_id, assigned_user_id, starts_at) WHERE status IN ('scheduled','confirmed');
`;

const APPOINTMENT_REMINDER_TENANT_DISCOVERY_SQL = [
  "CREATE OR REPLACE FUNCTION public.list_appointment_reminder_tenant_ids()",
  "RETURNS SETOF UUID LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$",
  "  SELECT DISTINCT a.tenant_id",
  "    FROM public.appointments a",
  "   WHERE a.reminder_at IS NOT NULL AND a.reminder_minutes IS NOT NULL",
  "     AND a.reminder_at <= now() AND a.starts_at > now()-interval '30 seconds'",
  "     AND a.status IN ('scheduled','confirmed')",
  "     AND EXISTS (",
  "       SELECT 1 FROM public.user_tenant_memberships m",
  "       JOIN public.app_users u ON u.id=m.user_id AND u.status='active'",
  "        WHERE m.tenant_id=a.tenant_id AND m.user_id IN (a.assigned_user_id,a.created_by_user_id)",
  "     )",
  "$$;",
  "REVOKE ALL ON FUNCTION public.list_appointment_reminder_tenant_ids() FROM PUBLIC;",
].join("\n");

export async function ensureAppointmentsTables(pool: Pool, runtimeRole = "bdc"): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const schema = await client.query<{ legacy_shape: boolean }>(`
      SELECT
        EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='appointments' AND column_name='appointment_time')
          AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='appointments' AND column_name='ghl_calendar_id')
          AND NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='appointments' AND column_name='starts_at') AS legacy_shape
    `);

    if (schema.rows[0]?.legacy_shape) {
      const archive = await client.query<{ exists: boolean }>(
        "SELECT to_regclass('public.appointments_legacy') IS NOT NULL AS exists",
      );
      if (archive.rows[0]?.exists) {
        throw new Error(
          "Legacy public.appointments detected, but public.appointments_legacy already exists; refusing to replace either table.",
        );
      }
      await client.query("ALTER TABLE public.appointments RENAME TO appointments_legacy");
      console.info(
        "[Appointments] preserved the incompatible legacy table as public.appointments_legacy",
      );
    }

    await client.query(APPOINTMENTS_SQL);
    await client.query(`ALTER TABLE public.appointment_evidence ENABLE ROW LEVEL SECURITY;
      ALTER TABLE public.appointment_evidence FORCE ROW LEVEL SECURITY;
      DROP POLICY IF EXISTS appointment_evidence_isolation ON public.appointment_evidence;
      CREATE POLICY appointment_evidence_isolation ON public.appointment_evidence FOR ALL TO PUBLIC
        USING (tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid)
        WITH CHECK (tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid);
      GRANT SELECT,INSERT,UPDATE ON public.appointment_evidence TO ${quotePostgresIdentifier(runtimeRole)};
      GRANT SELECT,UPDATE ON public.appointments TO ${quotePostgresIdentifier(runtimeRole)};`);
    await client.query(
      "CREATE INDEX IF NOT EXISTS appointments_reminder_due_idx ON public.appointments (reminder_at, tenant_id, starts_at) WHERE reminder_at IS NOT NULL AND reminder_minutes IS NOT NULL AND status IN ('scheduled','confirmed')",
    );
    await client.query(APPOINTMENT_REMINDER_TENANT_DISCOVERY_SQL);
    await client.query(
      "GRANT EXECUTE ON FUNCTION public.list_appointment_reminder_tenant_ids() TO " +
        quotePostgresIdentifier(runtimeRole),
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
