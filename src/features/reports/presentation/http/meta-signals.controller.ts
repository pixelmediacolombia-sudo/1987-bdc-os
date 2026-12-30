import { withTenantSnapshot } from "@/features/identity/infrastructure/persistence/postgres/tenant-transaction";
import { reportingUser, canViewDealerReports } from "./report-access";
import { metaSignalSummary } from "./meta-signal-summary.repository";
import type { Request, Response } from "express";
import type { Pool } from "pg";
import { UUID } from "@/features/contacts/presentation/http/contacts.route-helpers";

const CHANNELS = new Set(["", "whatsapp", "messenger", "instagram"]);
const STATES = new Set(["", "excluded", "pending", "compared", "sent", "confirmed", "failed"]);
const PAGE_SIZE = 25;

export class MetaSignalsController {
  constructor(private readonly pool: Pool) {}

  async get(request: Request, response: Response): Promise<void> {
    try {
      const user = await reportingUser(this.pool, request, response);
      if (!user) return;
      const query = request.query;
      const dealerId = typeof query.dealerId === "string" ? query.dealerId : "";
      const channel = typeof query.channel === "string" ? query.channel : "";
      const status = typeof query.status === "string" ? query.status : "";
      const offsetText =
        query.offset === undefined
          ? "0"
          : typeof query.offset === "string"
            ? query.offset
            : "invalid";
      if (
        Object.keys(query).some(
          (key) => !["dealerId", "channel", "status", "offset"].includes(key),
        ) ||
        !UUID.test(dealerId) ||
        !CHANNELS.has(channel) ||
        !STATES.has(status) ||
        (query.channel !== undefined && typeof query.channel !== "string") ||
        (query.status !== undefined && typeof query.status !== "string") ||
        !/^\d{1,5}$/.test(offsetText) ||
        Number(offsetText) > 10000
      ) {
        response.status(400).json({ error: "Revisa dealer, canal, estado y página de señales." });
        return;
      }
      const manager = await canViewDealerReports(this.pool, user, dealerId);
      if (!manager) {
        response.status(403).json({
          error: "Los reportes de Meta requieren acceso de gestor o administrador global.",
        });
        return;
      }
      const advisorId: string | null = null;
      const offset = Number(offsetText);
      const result = await withTenantSnapshot(this.pool, dealerId, async (client) => {
        const tenant = (
          await client.query<{ timeZone: string; generatedAt: Date }>(
            `SELECT timezone AS "timeZone",transaction_timestamp() AS "generatedAt" FROM public.tenants WHERE dealer_id=$1 AND status='active'`,
            [dealerId],
          )
        ).rows[0];
        if (!tenant) return null;
        const routes = manager
          ? (
              await client.query(
                `SELECT channel,event_name AS "eventName",selected_emitter AS "selectedEmitter",
             delivery_enabled AS "deliveryEnabled",version,changed_at AS "changedAt"
           FROM public.commercial_signal_routes WHERE tenant_id=$1 AND event_name='LeadSubmitted' ORDER BY channel`,
                [dealerId],
              )
            ).rows
          : [];
        const rows = (
          await client.query(
            `
          SELECT l.id::text,l.status,l.reason_code AS "reasonCode",l.compared_at AS "comparedAt",
            l.channel,l.emitter,l.route_version AS "routeVersion",l.provider_ack_id AS "providerAckId",
            l.delivered_at AS "deliveredAt",l.delivery_error AS "deliveryError",
            COALESCE(l.reason_code IN ('local_qa_fixture','apx_g08_qa') OR tp.provenance='qa_local' OR tp.advertised_vehicle_evidence_kind='qa',false) AS "isQa",
            jsonb_build_object('id',c.id,'name',COALESCE(NULLIF(trim(c.display_name),''),'Contacto sin nombre')) AS contact,
            jsonb_build_object('id',o.id,'title',o.title,'stage',o.stage) AS opportunity,
            CASE WHEN cv.id IS NOT NULL THEN jsonb_build_object('messageId',m.id,'conversationId',cv.id,
              'receivedAt',m.created_at,'adId',tp.ad_id,'campaignId',tp.campaign_id,'provenance',tp.provenance,
              'advertisedVehicle',CASE WHEN NULLIF(trim(tp.advertised_vehicle_vin),'') IS NOT NULL
                AND NULLIF(trim(tp.advertised_vehicle_reference),'') IS NOT NULL
                AND tp.advertised_vehicle_evidence_kind IN ('qa','provider_reference')
                THEN jsonb_build_object('vin',tp.advertised_vehicle_vin,
                  'reference',tp.advertised_vehicle_reference,'evidenceKind',tp.advertised_vehicle_evidence_kind) END) END AS origin,
            COALESCE(visits.items,'[]'::jsonb) AS appointments,
            COALESCE(visits.total,0)>10 AS "appointmentsTruncated"
          FROM public.commercial_signal_ledger l
          JOIN public.opportunities o ON o.id=l.opportunity_id AND o.tenant_id=l.tenant_id AND o.contact_id=l.contact_id
          JOIN public.contacts c ON c.id=l.contact_id AND c.tenant_id=l.tenant_id
          LEFT JOIN public.messages m ON m.id=l.source_message_id AND m.tenant_id=l.tenant_id AND m.direction='inbound'
          LEFT JOIN public.conversations cv ON cv.id=m.conversation_id AND cv.tenant_id=l.tenant_id AND cv.contact_id=l.contact_id
          LEFT JOIN public.marketing_touchpoints tp ON tp.id=l.touchpoint_id AND tp.tenant_id=l.tenant_id
            AND tp.message_id=m.id AND tp.conversation_id=cv.id AND tp.contact_id=l.contact_id
          LEFT JOIN LATERAL (
            SELECT jsonb_agg(v.item ORDER BY v.starts_at DESC,v.id DESC) FILTER (WHERE v.position<=10) AS items,max(v.total) AS total
            FROM (
              SELECT a.id,a.starts_at,row_number() OVER (ORDER BY a.starts_at DESC,a.id DESC) AS position,count(*) OVER () AS total,
                jsonb_build_object('id',a.id,'title',a.title,'startsAt',a.starts_at,'status',a.status,'vehicleVin',a.vehicle_vin,
                  'arrivalAt',e.arrival_at,'arrivalSource',e.arrival_source,'saleAt',e.sale_at,'saleSource',e.sale_source,'saleFolio',e.sale_folio) AS item
              FROM public.appointments a
              LEFT JOIN public.appointment_evidence e ON e.appointment_id=a.id AND e.tenant_id=a.tenant_id
              WHERE a.tenant_id=l.tenant_id AND a.opportunity_id=l.opportunity_id AND a.contact_id=l.contact_id
                AND ($2::uuid IS NULL OR a.assigned_user_id=$2::uuid)
            ) v
          ) visits ON true
          WHERE l.tenant_id=$1 AND l.event_name='LeadSubmitted'
            AND ($2::uuid IS NULL OR (o.assigned_user_id=$2::uuid AND cv.assigned_user_id=$2::uuid))
            AND ($3::text='' OR l.channel=$3) AND ($4::text='' OR l.status=$4)
          ORDER BY l.compared_at DESC,l.id DESC LIMIT $5::int OFFSET $6::int`,
            [dealerId, advisorId, channel, status, PAGE_SIZE + 1, offset],
          )
        ).rows;
        return {
          summary: await metaSignalSummary(client, dealerId, channel, status),
          generatedAt: tenant.generatedAt,
          timeZone: tenant.timeZone,
          routes,
          items: rows.slice(0, PAGE_SIZE),
          hasMore: rows.length > PAGE_SIZE,
        };
      });
      if (!result) {
        response.status(404).json({ error: "No encontramos este dealer activo." });
        return;
      }
      response.json({
        ...result,
        filters: { dealerId, channel, status, offset },
        limit: PAGE_SIZE,
        canViewRoutes: manager,
        evidence: {
          advertisedVehicle: "not_recorded",
          visits: "pending_source",
          sales: "pending_dms",
          adSpend: "not_connected",
        },
      });
    } catch {
      if (!response.headersSent)
        response.status(500).json({ error: "No pudimos consultar las señales de Meta." });
    }
  }
}
