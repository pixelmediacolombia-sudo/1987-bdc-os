import type { Pool, PoolClient } from "pg";
import type { Request, Response } from "express";
import {
  appendAudit,
  auditReference,
  requireAdmin,
  type IdentityRouteOptions,
} from "../route-helpers";

type Rules = {
  health: { warning: number; critical: number };
  webhookPending: { warningSeconds: number; criticalSeconds: number };
  webhookDeadLetter: { criticalCount: number };
  automationDeadLetter: { criticalCount: number };
  automationPending: { warningSeconds: number; criticalSeconds: number };
  outboundPerMinute: { warningCount: number; criticalCount: number };
};
type Metrics = {
  checkedAt: string;
  redisAvailable: boolean;
  webhookPendingAgeSeconds: number;
  webhookDeadLetter: number;
  automationDeadLetter: number;
  automationPendingAgeSeconds: number;
  outboundPerMinuteMax: number;
};
type Alert = {
  metric: keyof Rules;
  severity: "warning" | "critical";
  value: number;
  message: string;
  owner: string;
};
const DEFAULTS: Rules = {
  health: { warning: 1, critical: 3 },
  webhookPending: { warningSeconds: 60, criticalSeconds: 300 },
  webhookDeadLetter: { criticalCount: 1 },
  automationDeadLetter: { criticalCount: 1 },
  automationPending: { warningSeconds: 120, criticalSeconds: 300 },
  outboundPerMinute: { warningCount: 16, criticalCount: 20 },
};

async function withAdminTransaction<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.is_platform_admin','true',true)");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

function validRules(value: unknown): value is Rules {
  if (!value || typeof value !== "object") return false;
  const r = value as Rules;
  const int = (n: unknown, min: number, max: number): n is number =>
    Number.isInteger(n) && Number(n) >= min && Number(n) <= max;
  return Boolean(
    r.health &&
    int(r.health.warning, 1, 1) &&
    int(r.health.critical, 2, 10) &&
    r.webhookPending &&
    int(r.webhookPending.warningSeconds, 15, 3600) &&
    int(r.webhookPending.criticalSeconds, 60, 86400) &&
    r.webhookPending.criticalSeconds > r.webhookPending.warningSeconds &&
    r.webhookDeadLetter &&
    int(r.webhookDeadLetter.criticalCount, 1, 1000) &&
    r.automationDeadLetter &&
    int(r.automationDeadLetter.criticalCount, 1, 1000) &&
    r.automationPending &&
    int(r.automationPending.warningSeconds, 30, 3600) &&
    int(r.automationPending.criticalSeconds, 60, 86400) &&
    r.automationPending.criticalSeconds > r.automationPending.warningSeconds &&
    r.outboundPerMinute &&
    int(r.outboundPerMinute.warningCount, 1, 19) &&
    int(r.outboundPerMinute.criticalCount, 20, 20) &&
    r.outboundPerMinute.warningCount < r.outboundPerMinute.criticalCount,
  );
}

function alertsFor(m: Metrics, r: Rules, redisFailures: number): Alert[] {
  const out: Alert[] = [];
  if (!m.redisAvailable)
    out.push({
      metric: "health",
      severity: redisFailures >= r.health.critical ? "critical" : "warning",
      value: redisFailures,
      message: `Redis no disponible (${redisFailures} comprobación(es) reciente(s)).`,
      owner: "Plataforma",
    });
  if (m.webhookPendingAgeSeconds >= r.webhookPending.criticalSeconds)
    out.push({
      metric: "webhookPending",
      severity: "critical",
      value: m.webhookPendingAgeSeconds,
      message: "La cola de webhooks supera el umbral crítico de antigüedad.",
      owner: "Plataforma / Integraciones",
    });
  else if (m.webhookPendingAgeSeconds >= r.webhookPending.warningSeconds)
    out.push({
      metric: "webhookPending",
      severity: "warning",
      value: m.webhookPendingAgeSeconds,
      message: "Hay webhooks pendientes por encima del umbral de advertencia.",
      owner: "Plataforma / Integraciones",
    });
  if (m.webhookDeadLetter >= r.webhookDeadLetter.criticalCount)
    out.push({
      metric: "webhookDeadLetter",
      severity: "critical",
      value: m.webhookDeadLetter,
      message: "Hay webhooks en dead-letter.",
      owner: "Integraciones",
    });
  if (m.automationDeadLetter >= r.automationDeadLetter.criticalCount)
    out.push({
      metric: "automationDeadLetter",
      severity: "critical",
      value: m.automationDeadLetter,
      message: "Hay ejecuciones de automatización en dead-letter.",
      owner: "Plataforma / CRM",
    });
  if (m.automationPendingAgeSeconds >= r.automationPending.criticalSeconds)
    out.push({
      metric: "automationPending",
      severity: "critical",
      value: m.automationPendingAgeSeconds,
      message: "La cola de automatizaciones supera el umbral crítico.",
      owner: "Plataforma / CRM",
    });
  else if (m.automationPendingAgeSeconds >= r.automationPending.warningSeconds)
    out.push({
      metric: "automationPending",
      severity: "warning",
      value: m.automationPendingAgeSeconds,
      message: "Hay automatizaciones pendientes por encima del umbral de advertencia.",
      owner: "Plataforma / CRM",
    });
  if (m.outboundPerMinuteMax >= r.outboundPerMinute.criticalCount)
    out.push({
      metric: "outboundPerMinute",
      severity: "critical",
      value: m.outboundPerMinuteMax,
      message: "Un dealer alcanzó el límite duro de entregas por minuto.",
      owner: "Plataforma / Integraciones",
    });
  else if (m.outboundPerMinuteMax >= r.outboundPerMinute.warningCount)
    out.push({
      metric: "outboundPerMinute",
      severity: "warning",
      value: m.outboundPerMinuteMax,
      message: "Un dealer está cerca del límite duro de entregas por minuto.",
      owner: "Plataforma / Integraciones",
    });
  return out;
}

export class AdminControlsController {
  constructor(
    private readonly pool: Pool,
    private readonly options: IdentityRouteOptions,
  ) {}

  private async metrics(): Promise<Metrics> {
    const now = Date.now();
    let redisAvailable = false;
    let webhookPendingAgeSeconds = 0;
    let webhookDeadLetter = 0;
    try {
      redisAvailable = (await this.options.redisPing?.()) === "PONG";
      webhookDeadLetter = (await this.options.redisDeadLetterCount?.()) ?? 0;
      const oldest = await this.options.webhookPendingOldest?.();
      if (oldest !== null && oldest !== undefined)
        webhookPendingAgeSeconds = Math.max(0, Math.floor((now - oldest) / 1000));
    } catch {
      redisAvailable = false;
    }
    const tenants = await this.pool.query<{ dealer_id: string }>(
      "SELECT dealer_id::text FROM public.list_tenant_route_ids()",
    );
    let automationDeadLetter = 0,
      automationPendingAgeSeconds = 0,
      outboundPerMinuteMax = 0;
    const client = await this.pool.connect();
    try {
      for (const { dealer_id: tenantId } of tenants.rows) {
        await client.query("BEGIN");
        try {
          await client.query("SELECT set_config('app.tenant_id',$1,true)", [tenantId]);
          const rows = await client.query<{
            dead: string;
            pending_age: string | null;
            outbound: string;
          }>(`SELECT
            (SELECT count(*) FROM public.automation_runs WHERE status='dead_letter')::text AS dead,
            (SELECT greatest(0,extract(epoch FROM now()-min(created_at)))::int FROM public.automation_runs WHERE status IN ('queued','waiting') AND available_at<=now())::text AS pending_age,
            (SELECT count(*) FROM public.automation_message_deliveries WHERE status IN ('sent','processing','uncertain') AND updated_at>=now()-interval '1 minute')::text AS outbound`);
          const v = rows.rows[0];
          if (v) {
            automationDeadLetter += Number(v.dead);
            automationPendingAgeSeconds = Math.max(
              automationPendingAgeSeconds,
              Number(v.pending_age ?? 0),
            );
            outboundPerMinuteMax = Math.max(outboundPerMinuteMax, Number(v.outbound));
          }
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK").catch(() => undefined);
          throw error;
        }
      }
    } finally {
      client.release();
    }
    return {
      checkedAt: new Date(now).toISOString(),
      redisAvailable,
      webhookPendingAgeSeconds,
      webhookDeadLetter,
      automationDeadLetter,
      automationPendingAgeSeconds,
      outboundPerMinuteMax,
    };
  }

  async get(request: Request, response: Response): Promise<void> {
    try {
      if (!(await requireAdmin(this.pool, request, response))) return;
      const metrics = await this.metrics();
      const result = await withAdminTransaction(this.pool, async (client) => {
        await client.query(
          "INSERT INTO public.platform_control_health_checks(redis_available) VALUES($1)",
          [metrics.redisAvailable],
        );
        await client.query(
          "DELETE FROM public.platform_control_health_checks WHERE checked_at<now()-interval '1 day'",
        );
        const rule = await client.query<{ version: string; rules: Rules }>(
          "SELECT version::text,rules FROM public.platform_alert_rule_versions ORDER BY version DESC LIMIT 1",
        );
        const failures = await client.query<{ n: string }>(
          "SELECT count(*)::text n FROM public.platform_control_health_checks WHERE NOT redis_available AND checked_at>=now()-interval '90 seconds'",
        );
        const active = alertsFor(
          metrics,
          rule.rows[0]?.rules ?? DEFAULTS,
          Number(failures.rows[0]?.n ?? 0),
        );
        const keys = active.map((a) => a.metric);
        if (keys.length) {
          await client.query(
            "UPDATE public.platform_alert_events SET status='resolved',resolved_at=now(),updated_at=now() WHERE status='open' AND NOT(metric=ANY($1::text[]))",
            [keys],
          );
          for (const a of active) {
            await client.query(
              "UPDATE public.platform_alert_events SET status='resolved',resolved_at=now(),updated_at=now() WHERE status='open' AND metric=$1 AND severity<>$2",
              [a.metric, a.severity],
            );
            await client.query(
              `INSERT INTO public.platform_alert_events(metric,severity,value) VALUES($1,$2,$3) ON CONFLICT (metric) WHERE status='open' DO UPDATE SET value=EXCLUDED.value,updated_at=now()`,
              [a.metric, a.severity, a.value],
            );
          }
        } else
          await client.query(
            "UPDATE public.platform_alert_events SET status='resolved',resolved_at=now(),updated_at=now() WHERE status='open'",
          );
        const events = await client.query(
          "SELECT metric,severity,value::float,status,opened_at,updated_at,resolved_at FROM public.platform_alert_events ORDER BY id DESC LIMIT 30",
        );
        return {
          rules: rule.rows[0]?.rules ?? DEFAULTS,
          version: Number(rule.rows[0]?.version ?? 0),
          alerts: active,
          events: events.rows,
          redisFailures: Number(failures.rows[0]?.n ?? 0),
        };
      });
      response.json({ ...result, metrics });
    } catch {
      response.status(500).json({ error: "No pudimos cargar los controles globales." });
    }
  }

  async preview(request: Request, response: Response): Promise<void> {
    try {
      if (!(await requireAdmin(this.pool, request, response))) return;
      if (!validRules(request.body?.rules)) {
        response.status(400).json({ error: "Las reglas están fuera de los rangos permitidos." });
        return;
      }
      const metrics = await this.metrics();
      const fails = await this.pool.query<{ n: string }>(
        "SELECT count(*)::text n FROM public.platform_control_health_checks WHERE NOT redis_available AND checked_at>=now()-interval '90 seconds'",
      );
      response.json({
        metrics,
        alerts: alertsFor(metrics, request.body.rules, Number(fails.rows[0]?.n ?? 0)),
      });
    } catch {
      response.status(500).json({ error: "No pudimos generar la vista previa." });
    }
  }

  async save(request: Request, response: Response): Promise<void> {
    try {
      const actor = await requireAdmin(this.pool, request, response);
      if (!actor) return;
      if (!validRules(request.body?.rules)) {
        response.status(400).json({ error: "Las reglas están fuera de los rangos permitidos." });
        return;
      }
      const version = await withAdminTransaction(this.pool, async (client) => {
        const row = await client.query<{ version: string }>(
          "INSERT INTO public.platform_alert_rule_versions(rules,actor_user_id) VALUES($1::jsonb,$2) RETURNING version::text",
          [JSON.stringify(request.body.rules), actor.id],
        );
        await appendAudit(client, {
          actor,
          category: "settings",
          action: "platform.alert_rules.updated",
          summary: "Se actualizaron las reglas locales de alertas de plataforma.",
          referenceId: auditReference(request),
          entityId: row.rows[0]!.version,
        });
        return Number(row.rows[0]!.version);
      });
      response.json({ version });
    } catch {
      response.status(500).json({ error: "No pudimos guardar las reglas." });
    }
  }

  async rollback(request: Request, response: Response): Promise<void> {
    try {
      const actor = await requireAdmin(this.pool, request, response);
      if (!actor) return;
      const previous = await this.pool.query<{ rules: Rules; version: string }>(
        "SELECT rules,version::text FROM public.platform_alert_rule_versions ORDER BY version DESC OFFSET 1 LIMIT 1",
      );
      if (!previous.rows[0]) {
        response.status(409).json({ error: "No existe una versión anterior para restaurar." });
        return;
      }
      const version = await withAdminTransaction(this.pool, async (client) => {
        const row = await client.query<{ version: string }>(
          "INSERT INTO public.platform_alert_rule_versions(rules,actor_user_id) VALUES($1::jsonb,$2) RETURNING version::text",
          [JSON.stringify(previous.rows[0]!.rules), actor.id],
        );
        await appendAudit(client, {
          actor,
          category: "settings",
          action: "platform.alert_rules.rolled_back",
          summary: `Se restauró la versión previa ${previous.rows[0]!.version} de reglas locales.`,
          referenceId: auditReference(request),
          entityId: row.rows[0]!.version,
        });
        return Number(row.rows[0]!.version);
      });
      response.json({ version });
    } catch {
      response.status(500).json({ error: "No pudimos restaurar la versión anterior." });
    }
  }
}
