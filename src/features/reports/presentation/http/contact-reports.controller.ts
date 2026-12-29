import { reportingUser, canViewDealerReports } from "./report-access";
import type { Request, Response } from "express";
import type { Pool } from "pg";
import { UUID, withTenant } from "@/features/contacts/presentation/http/contacts.route-helpers";

const CHANNELS = new Set(["messenger", "facebook", "instagram", "whatsapp"]);
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const CHANNEL_SQL =
  "CASE WHEN lower(cv.channel) IN ('fb','facebook','messenger') THEN 'messenger' WHEN lower(cv.channel) IN ('ig','instagram') THEN 'instagram' ELSE lower(cv.channel) END";

function validDate(value: string): boolean {
  if (!DATE_PATTERN.test(value)) return false;
  const parsed = new Date(value + "T00:00:00.000Z");
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function shiftDate(value: string, days: number): string {
  const date = new Date(value + "T00:00:00.000Z");
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export class ContactReportsController {
  constructor(private readonly pool: Pool) {}

  async getContacts(request: Request, response: Response): Promise<void> {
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

      if (!UUID.test(dealerId)) {
        response.status(400).json({ error: "Selecciona un dealer válido." });
        return;
      }
      if (!(await canViewDealerReports(this.pool, user, dealerId))) {
        response.status(403).json({ error: "No tienes acceso a este dealer." });
        return;
      }
      if (!validDate(from) || !validDate(to)) {
        response.status(400).json({ error: "Selecciona un período válido." });
        return;
      }
      const days =
        Math.round((Date.parse(to + "T00:00:00Z") - Date.parse(from + "T00:00:00Z")) / 86_400_000) +
        1;
      if (days < 1 || days > 366) {
        response.status(400).json({ error: "El período debe tener entre 1 y 366 días." });
        return;
      }
      if (channel && !CHANNELS.has(channel)) {
        response.status(400).json({ error: "El canal seleccionado no es válido." });
        return;
      }
      if (assignedUserId && !UUID.test(assignedUserId)) {
        response.status(400).json({ error: "El responsable seleccionado no es válido." });
        return;
      }
      const advisorId: string | null = null;
      if (advisorId && assignedUserId && assignedUserId !== advisorId) {
        response.status(403).json({ error: "Solo puedes consultar tus propios reportes." });
        return;
      }

      const report = await withTenant(this.pool, dealerId, async (client) => {
        const tenant = await client.query<{ timeZone: string | null }>(
          "SELECT timezone AS \"timeZone\" FROM public.tenants WHERE dealer_id=$1::uuid AND status='active'",
          [dealerId],
        );
        if (!tenant.rows[0]) return null;
        const timeZone = tenant.rows[0].timeZone || "America/Bogota";
        const previousTo = shiftDate(from, -1);
        const previousFrom = shiftDate(from, -days);
        const bounds = await client.query<{
          fromAt: Date;
          untilAt: Date;
          previousFromAt: Date;
          previousUntilAt: Date;
        }>(
          'SELECT ($1::date::timestamp AT TIME ZONE $3) AS "fromAt", ' +
            '(($2::date + 1)::timestamp AT TIME ZONE $3) AS "untilAt", ' +
            '($4::date::timestamp AT TIME ZONE $3) AS "previousFromAt", ' +
            '(($5::date + 1)::timestamp AT TIME ZONE $3) AS "previousUntilAt"',
          [from, to, timeZone, previousFrom, previousTo],
        );
        const currentStart = bounds.rows[0]!.fromAt;
        const currentEnd = bounds.rows[0]!.untilAt;
        const previousStart = bounds.rows[0]!.previousFromAt;
        const previousEnd = bounds.rows[0]!.previousUntilAt;
        const conversationMatch = (
          alias: string,
        ) => `($4::text='' OR ($4 IN ('messenger','facebook') AND lower(${alias}.channel) IN ('messenger','facebook','fb'))
          OR ($4='instagram' AND lower(${alias}.channel) IN ('instagram','ig'))
          OR ($4='whatsapp' AND lower(${alias}.channel)='whatsapp'))
          AND ($5::uuid IS NULL OR ${alias}.assigned_user_id=$5::uuid)`;
        const filterSql = [
          "c.tenant_id=$1::uuid AND c.created_at >= $2 AND c.created_at < $3",
          "AND ($4::text='' AND $5::uuid IS NULL OR EXISTS (SELECT 1 FROM public.conversations AS fc",
          "WHERE fc.tenant_id=c.tenant_id AND fc.contact_id=c.id",
          `AND ${conversationMatch("fc")}))`,
        ].join(" ");
        const selectedAssignee = advisorId || assignedUserId || null;
        const currentArgs = [dealerId, currentStart, currentEnd, channel, selectedAssignee];
        const summaryResult = await client.query<{
          newContacts: number;
          withConversation: number;
          reachable: number;
          consentGranted: number;
          consentDenied: number;
          consentUnknown: number;
          manualSource: number;
          metaSource: number;
        }>(
          'SELECT COUNT(*)::int AS "newContacts", ' +
            'COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM public.conversations cv WHERE cv.tenant_id=c.tenant_id AND cv.contact_id=c.id))::int AS "withConversation", ' +
            "COUNT(*) FILTER (WHERE NULLIF(trim(c.phone),'') IS NOT NULL OR NULLIF(trim(c.email),'') IS NOT NULL)::int AS reachable, " +
            "COUNT(*) FILTER (WHERE c.consent_state='granted')::int AS \"consentGranted\", " +
            "COUNT(*) FILTER (WHERE c.consent_state='denied')::int AS \"consentDenied\", " +
            "COUNT(*) FILTER (WHERE c.consent_state='unknown')::int AS \"consentUnknown\", " +
            "COUNT(*) FILTER (WHERE c.provider_contact_id LIKE 'manual:%')::int AS \"manualSource\", " +
            "COUNT(*) FILTER (WHERE c.provider_contact_id NOT LIKE 'manual:%')::int AS \"metaSource\" " +
            "FROM public.contacts AS c WHERE " +
            filterSql,
          currentArgs,
        );
        const previousCount = await client.query<{ count: number }>(
          "SELECT COUNT(*)::int AS count FROM public.contacts AS c WHERE " + filterSql,
          [dealerId, previousStart, previousEnd, channel, selectedAssignee],
        );
        const daily = await client.query<{ date: string; contacts: number }>(
          "WITH days AS (SELECT generate_series($7::date, $8::date, interval '1 day')::date AS day), " +
            "grouped AS (SELECT (c.created_at AT TIME ZONE $6)::date AS day, COUNT(*)::int AS contacts " +
            "FROM public.contacts AS c WHERE " +
            filterSql +
            " GROUP BY 1) " +
            "SELECT to_char(days.day, 'YYYY-MM-DD') AS date, COALESCE(grouped.contacts, 0)::int AS contacts " +
            "FROM days LEFT JOIN grouped USING (day) ORDER BY days.day",
          [...currentArgs, timeZone, from, to],
        );
        const channels = await client.query<{ channel: string; contacts: number }>(
          "SELECT " +
            CHANNEL_SQL +
            " AS channel, COUNT(DISTINCT c.id)::int AS contacts " +
            "FROM public.contacts AS c JOIN public.conversations AS cv ON cv.tenant_id=c.tenant_id AND cv.contact_id=c.id " +
            "WHERE " +
            filterSql +
            " AND " +
            conversationMatch("cv") +
            " GROUP BY 1 ORDER BY contacts DESC, channel",
          currentArgs,
        );
        const assignees = await client.query<{ id: string; name: string }>(
          "SELECT u.id::text AS id, u.display_name AS name " +
            "FROM public.user_tenant_memberships AS m JOIN public.app_users AS u ON u.id=m.user_id AND u.status='active' " +
            "WHERE m.tenant_id=$1::uuid AND ($2::uuid IS NULL OR m.user_id=$2::uuid) ORDER BY lower(u.display_name), u.id",
          [dealerId, advisorId],
        );
        const recentContacts = await client.query<{
          id: string;
          name: string;
          source: "manual" | "meta";
          consentState: string;
          createdAt: Date;
          channels: string[];
        }>(
          "SELECT c.id::text AS id, COALESCE(NULLIF(trim(c.display_name),''), 'Contacto sin nombre') AS name, " +
            "CASE WHEN c.provider_contact_id LIKE 'manual:%' THEN 'manual' ELSE 'meta' END AS source, " +
            'c.consent_state AS "consentState", c.created_at AS "createdAt", ' +
            "COALESCE(array_agg(DISTINCT " +
            CHANNEL_SQL +
            ") FILTER (WHERE cv.channel IS NOT NULL), ARRAY[]::text[]) AS channels " +
            "FROM public.contacts AS c LEFT JOIN public.conversations AS cv ON cv.tenant_id=c.tenant_id AND cv.contact_id=c.id AND " +
            conversationMatch("cv") +
            " " +
            "WHERE " +
            filterSql +
            " GROUP BY c.id ORDER BY c.created_at DESC, c.id DESC LIMIT 8",
          currentArgs,
        );
        const summary = summaryResult.rows[0] ?? {
          newContacts: 0,
          withConversation: 0,
          reachable: 0,
          consentGranted: 0,
          consentDenied: 0,
          consentUnknown: 0,
          manualSource: 0,
          metaSource: 0,
        };
        return {
          period: { from, to, timeZone, previousFrom, previousTo },
          filters: { dealerId, channel, assignedUserId: selectedAssignee ?? "" },
          summary: {
            newContacts: summary.newContacts,
            previousPeriodContacts: previousCount.rows[0]?.count ?? 0,
            withConversation: summary.withConversation,
            reachable: summary.reachable,
            consentGranted: summary.consentGranted,
            consentDenied: summary.consentDenied,
            consentUnknown: summary.consentUnknown,
          },
          daily: daily.rows,
          channels: channels.rows,
          sources: [
            { source: "manual", contacts: summary.manualSource },
            { source: "meta", contacts: summary.metaSource },
          ],
          consent: [
            { state: "granted", contacts: summary.consentGranted },
            { state: "unknown", contacts: summary.consentUnknown },
            { state: "denied", contacts: summary.consentDenied },
          ],
          assignees: assignees.rows,
          recentContacts: recentContacts.rows,
        };
      });
      if (!report) {
        response.status(404).json({ error: "No encontramos este dealer activo." });
        return;
      }
      if (assignedUserId && !report.assignees.some((assignee) => assignee.id === assignedUserId)) {
        response
          .status(400)
          .json({ error: "El responsable seleccionado no pertenece a este dealer." });
        return;
      }
      // Generation time describes this live query, not a historical snapshot.
      response.status(200).json({ ...report, generatedAt: new Date().toISOString() });
    } catch (error) {
      const code =
        error &&
        typeof error === "object" &&
        "code" in error &&
        typeof error.code === "string" &&
        /^[A-Z0-9]{1,10}$/.test(error.code)
          ? error.code
          : "unknown";
      console.error("[contact-reports] failed to load contact report", { code });
      if (!response.headersSent)
        response.status(500).json({ error: "No pudimos cargar los reportes de contactos." });
    }
  }
}
