import { reportingUser, canViewDealerReports } from "./report-access";
import type { Request, Response } from "express";
import type { Pool } from "pg";
import { UUID, withTenant } from "@/features/contacts/presentation/http/contacts.route-helpers";

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const CHANNELS = new Set(["", "whatsapp", "messenger", "instagram"]);

function validDate(value: string): boolean {
  if (!DATE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}
type Row = {
  weekStart: string | null;
  campaignId: string | null;
  adId: string | null;
  messages: number;
  uniqueChats: number;
  qualifiedContacts: number;
  linkedAppointments: number;
  groupingLevel: number;
};

export class CohortReportsController {
  constructor(private readonly pool: Pool) {}

  async get(request: Request, response: Response): Promise<void> {
    try {
      const user = await reportingUser(this.pool, request, response);
      if (!user) return;
      const dealerId = typeof request.query.dealerId === "string" ? request.query.dealerId : "";
      const from = typeof request.query.from === "string" ? request.query.from : "";
      const to = typeof request.query.to === "string" ? request.query.to : "";
      const channel =
        typeof request.query.channel === "string" ? request.query.channel.trim().toLowerCase() : "";
      const assignedUserId =
        typeof request.query.assignedUserId === "string" ? request.query.assignedUserId : "";
      if (
        !UUID.test(dealerId) ||
        !validDate(from) ||
        !validDate(to) ||
        from > to ||
        !CHANNELS.has(channel) ||
        (assignedUserId && !UUID.test(assignedUserId))
      ) {
        response.status(400).json({ error: "Revisa los filtros del reporte." });
        return;
      }
      const days =
        Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) +
        1;
      if (days < 1 || days > 366) {
        response.status(400).json({ error: "El período debe tener entre 1 y 366 días." });
        return;
      }
      if (!(await canViewDealerReports(this.pool, user, dealerId))) {
        response.status(403).json({ error: "No tienes acceso a este dealer." });
        return;
      }
      const advisorId: string | null = null;
      if (advisorId && assignedUserId && assignedUserId !== advisorId) {
        response.status(403).json({ error: "Solo puedes consultar tus propios reportes." });
        return;
      }
      const selectedAssignee = advisorId || assignedUserId || null;
      const cutoffAt = new Date();
      const report = await withTenant(this.pool, dealerId, async (client) => {
        const tenant = (
          await client.query<{ timeZone: string }>(
            `SELECT timezone AS "timeZone" FROM public.tenants WHERE dealer_id=$1::uuid AND status='active'`,
            [dealerId],
          )
        ).rows[0];
        if (!tenant) return null;
        if (assignedUserId) {
          const member = await client.query(
            "SELECT 1 FROM public.user_tenant_memberships WHERE tenant_id=$1::uuid AND user_id=$2::uuid",
            [dealerId, assignedUserId],
          );
          if (!member.rowCount) return { invalidAssignee: true as const };
        }
        const bounds = (
          await client.query<{ fromAt: Date; untilAt: Date }>(
            `SELECT ($1::date::timestamp AT TIME ZONE $3) AS "fromAt",
                  (($2::date+1)::timestamp AT TIME ZONE $3) AS "untilAt"`,
            [from, to, tenant.timeZone],
          )
        ).rows[0]!;
        const rows = (
          await client.query<Row>(
            `
          WITH base AS (
            SELECT to_char(date_trunc('week',m.created_at AT TIME ZONE $5),'YYYY-MM-DD') AS week_start,
              tp.campaign_id,tp.ad_id,m.id AS message_id,cv.id AS conversation_id,
              q.contact_id AS qualified_contact_id,a.id AS appointment_id
            FROM public.messages m
            JOIN public.conversations cv ON cv.tenant_id=m.tenant_id AND cv.id=m.conversation_id
            LEFT JOIN public.marketing_touchpoints tp ON tp.tenant_id=m.tenant_id AND tp.message_id=m.id
            LEFT JOIN public.commercial_qualification q ON q.tenant_id=m.tenant_id
              AND q.source_message_id=m.id AND q.status IN ('high_potential','ready_to_advance')
              AND q.bdc_reviewed_at IS NOT NULL AND q.bdc_reviewed_at <= $4
            LEFT JOIN public.commercial_signal_ledger ledger ON ledger.tenant_id=m.tenant_id
              AND ledger.source_message_id=m.id AND ledger.status IN ('pending','compared','sent','confirmed')
            LEFT JOIN public.appointments a ON a.tenant_id=ledger.tenant_id
              AND a.opportunity_id=ledger.opportunity_id AND a.contact_id=ledger.contact_id AND a.status IN ('scheduled','confirmed','completed','no_show')
              AND a.created_at <= $4
            WHERE m.tenant_id=$1::uuid AND m.direction='inbound'
              AND m.created_at >= $2 AND m.created_at < $3 AND m.created_at <= $4
              AND ($6::uuid IS NULL OR cv.assigned_user_id=$6::uuid)
              AND ($7::text='' OR ($7='messenger' AND lower(cv.channel) IN ('fb','facebook','messenger'))
                OR ($7='instagram' AND lower(cv.channel) IN ('ig','instagram'))
                OR ($7='whatsapp' AND lower(cv.channel)='whatsapp'))
          )
          SELECT week_start AS "weekStart",campaign_id AS "campaignId",ad_id AS "adId",
            count(DISTINCT message_id)::int AS messages,
            count(DISTINCT conversation_id)::int AS "uniqueChats",
            count(DISTINCT qualified_contact_id)::int AS "qualifiedContacts",
            count(DISTINCT appointment_id)::int AS "linkedAppointments",
            GROUPING(week_start,campaign_id,ad_id)::int AS "groupingLevel"
          FROM base GROUP BY GROUPING SETS ((),(week_start,campaign_id,ad_id))
          ORDER BY "groupingLevel" DESC,"weekStart" DESC,"campaignId" NULLS LAST,"adId" NULLS LAST`,
            [
              dealerId,
              bounds.fromAt,
              bounds.untilAt,
              cutoffAt,
              tenant.timeZone,
              selectedAssignee,
              channel,
            ],
          )
        ).rows;
        const total = rows.find((row) => row.groupingLevel === 7) ?? {
          messages: 0,
          uniqueChats: 0,
          qualifiedContacts: 0,
          linkedAppointments: 0,
        };
        const groups = rows.filter((row) => row.groupingLevel === 0);
        return {
          cutoffAt,
          period: { from, to, timeZone: tenant.timeZone },
          filters: { dealerId, channel, assignedUserId: selectedAssignee ?? "" },
          summary: {
            messages: total.messages,
            uniqueChats: total.uniqueChats,
            qualifiedContacts: total.qualifiedContacts,
            linkedAppointments: total.linkedAppointments,
          },
          cohorts: groups.slice(0, 100).map(({ groupingLevel: _level, ...row }) => row),
          truncated: groups.length > 100,
          evidence: { visits: "pending_source", sales: "pending_dms", adSpend: "not_connected" },
        };
      });
      if (!report) {
        response.status(404).json({ error: "No encontramos ese dealer activo." });
        return;
      }
      if ("invalidAssignee" in report) {
        response.status(400).json({ error: "El responsable no pertenece a este dealer." });
        return;
      }
      response.json(report);
    } catch (error) {
      const code =
        error && typeof error === "object" && "code" in error && typeof error.code === "string"
          ? error.code
          : "unknown";
      console.error("[cohort-reports] failed", { code });
      if (!response.headersSent)
        response.status(500).json({ error: "No pudimos cargar el reporte de cohortes." });
    }
  }
}
