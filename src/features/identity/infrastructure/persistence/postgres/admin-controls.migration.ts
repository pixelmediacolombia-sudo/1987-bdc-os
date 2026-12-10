import type { Pool } from "pg";

export const ADMIN_CONTROLS_SQL = `
CREATE TABLE IF NOT EXISTS public.platform_alert_rule_versions (
  version BIGSERIAL PRIMARY KEY,
  rules JSONB NOT NULL CHECK (jsonb_typeof(rules)='object'),
  actor_user_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS public.platform_alert_events (
  id BIGSERIAL PRIMARY KEY,
  metric TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('warning','critical')),
  value NUMERIC NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved')),
  opened_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS platform_alert_events_open_metric_uq
  ON public.platform_alert_events(metric) WHERE status='open';
CREATE TABLE IF NOT EXISTS public.platform_control_health_checks (
  id BIGSERIAL PRIMARY KEY, redis_available BOOLEAN NOT NULL, checked_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS platform_control_health_checks_time_idx ON public.platform_control_health_checks(checked_at DESC);
INSERT INTO public.platform_alert_rule_versions(rules)
SELECT '{"health":{"warning":1,"critical":3},"webhookPending":{"warningSeconds":60,"criticalSeconds":300},"webhookDeadLetter":{"criticalCount":1},"automationDeadLetter":{"criticalCount":1},"automationPending":{"warningSeconds":120,"criticalSeconds":300},"outboundPerMinute":{"warningCount":16,"criticalCount":20}}'::jsonb
WHERE NOT EXISTS (SELECT 1 FROM public.platform_alert_rule_versions);
GRANT SELECT,INSERT,UPDATE ON public.platform_alert_rule_versions,public.platform_alert_events,public.platform_control_health_checks TO __RUNTIME_ROLE__;
GRANT USAGE,SELECT ON SEQUENCE public.platform_alert_rule_versions_version_seq,public.platform_alert_events_id_seq,public.platform_control_health_checks_id_seq TO __RUNTIME_ROLE__;
`;

export async function ensureAdminControls(pool: Pool, runtimeRole = "bdc"): Promise<void> {
  const role = `"${runtimeRole.replace(/"/g, '""')}"`;
  await pool.query(ADMIN_CONTROLS_SQL.replaceAll("__RUNTIME_ROLE__", role));
}
