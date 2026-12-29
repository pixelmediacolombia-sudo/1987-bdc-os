import type { Request, Response } from "express";
import type { Pool } from "pg";
import { isTenantManager } from "@/features/identity/application/tenant-membership.service";
import { withTenant } from "@/features/identity/infrastructure/persistence/postgres/tenant-transaction";
import { activeSession, appendAudit, auditReference, type IdentityUser } from "../route-helpers";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function reviewer(
  pool: Pool,
  request: Request,
  response: Response,
): Promise<{ user: IdentityUser; dealerId: string } | undefined> {
  const dealerId = request.params.dealerId;
  if (typeof dealerId !== "string" || !UUID.test(dealerId)) {
    response.status(400).json({ error: "El identificador del dealer no es válido." });
    return;
  }
  const user = await activeSession(pool, request);
  if (!user) {
    response.status(401).json({ error: "Inicia sesión para continuar." });
    return;
  }
  if (user.account_type !== "admin" && !(await isTenantManager(pool, user.id, dealerId))) {
    response
      .status(403)
      .json({ error: "Esta revisión requiere un gestor del dealer o administrador." });
    return;
  }
  return { user, dealerId };
}

export class AttributionReviewController {
  constructor(private readonly pool: Pool) {}

  async list(request: Request, response: Response): Promise<void> {
    try {
      const access = await reviewer(this.pool, request, response);
      if (!access) return;
      const reviews = await withTenant(this.pool, access.dealerId, async (client) => {
        const events = await client.query<{
          id: string;
          eventId: string;
          contactId: string;
          contactName: string | null;
          reason: string | null;
          createdAt: Date;
        }>(
          `SELECT e.id::text AS id,e.event_id AS "eventId",e.contact_id::text AS "contactId",
                   c.display_name AS "contactName",e.attribution_review_reason AS reason,
                   e.created_at AS "createdAt"
              FROM public.capi_events e
              JOIN public.contacts c ON c.id=e.contact_id AND c.tenant_id=e.dealer_id
             WHERE e.dealer_id=$1 AND e.status='needs_attribution_review'
             ORDER BY e.created_at,e.id LIMIT 50`,
          [access.dealerId],
        );
        if (!events.rows.length) return [];
        const candidates = await client.query<{
          id: string;
          contactId: string;
          providerMessageId: string;
          adId: string | null;
          campaignId: string | null;
          occurredAt: Date | null;
          recordedAt: Date;
        }>(
          `SELECT id::text AS id,contact_id::text AS "contactId",
                   provider_message_id AS "providerMessageId",ad_id AS "adId",
                   campaign_id AS "campaignId",occurred_at AS "occurredAt",recorded_at AS "recordedAt"
              FROM (SELECT tp.*,row_number() OVER (PARTITION BY contact_id ORDER BY recorded_at DESC,id DESC) AS position
                      FROM public.marketing_touchpoints tp
                     WHERE tenant_id=$1 AND contact_id=ANY($2::uuid[])
                       AND ctwa_clid IS NOT NULL) ranked
             WHERE position<=20 ORDER BY "contactId",position`,
          [access.dealerId, events.rows.map((event) => event.contactId)],
        );
        const messages = await client.query<{
          id: string;
          contactId: string;
          externalId: string | null;
          createdAt: Date;
          hasAttribution: boolean;
        }>(
          `SELECT id::text AS id,contact_id::text AS "contactId",external_id AS "externalId",
                   created_at AS "createdAt",has_attribution AS "hasAttribution"
              FROM (SELECT m.*,cv.contact_id,tp.id IS NOT NULL AS has_attribution,
                           row_number() OVER (PARTITION BY cv.contact_id ORDER BY m.created_at DESC,m.id DESC) AS position
                      FROM public.messages m
                      JOIN public.conversations cv ON cv.id=m.conversation_id AND cv.tenant_id=m.tenant_id
                      LEFT JOIN public.marketing_touchpoints tp ON tp.tenant_id=m.tenant_id AND tp.message_id=m.id
                     WHERE m.tenant_id=$1 AND cv.contact_id=ANY($2::uuid[]) AND m.direction='inbound') ranked
             WHERE position<=20 ORDER BY "contactId",position`,
          [access.dealerId, events.rows.map((event) => event.contactId)],
        );
        return events.rows.map((event) => ({
          ...event,
          candidates: candidates.rows.filter(
            (candidate) => candidate.contactId === event.contactId,
          ),
          messages: messages.rows.filter((message) => message.contactId === event.contactId),
        }));
      });
      response.json({ reviews });
    } catch {
      if (!response.headersSent)
        response.status(500).json({ error: "No pudimos cargar las revisiones de origen." });
    }
  }

  async resolve(request: Request, response: Response): Promise<void> {
    try {
      const access = await reviewer(this.pool, request, response);
      if (!access) return;
      const eventId = request.params.eventId;
      const body = request.body as Record<string, unknown>;
      const decision = body?.decision;
      const touchpointId = body?.touchpointId;
      const sourceMessageId = body?.sourceMessageId;
      const note = typeof body?.note === "string" ? body.note.trim() : "";
      if (
        typeof eventId !== "string" ||
        !UUID.test(eventId) ||
        (decision !== "click" && decision !== "organic") ||
        (decision === "click" && (typeof touchpointId !== "string" || !UUID.test(touchpointId))) ||
        (decision === "organic" &&
          (typeof sourceMessageId !== "string" || !UUID.test(sourceMessageId))) ||
        note.length < 10 ||
        note.length > 500
      ) {
        response.status(400).json({
          error: "Indica una decisión, una fuente válida y un motivo de 10 a 500 caracteres.",
        });
        return;
      }
      const result = await withTenant(this.pool, access.dealerId, async (client) => {
        const event = await client.query<{ contact_id: string; status: string }>(
          "SELECT contact_id::text,status FROM public.capi_events WHERE dealer_id=$1 AND id=$2 FOR UPDATE",
          [access.dealerId, eventId],
        );
        if (!event.rows[0]) return { kind: "missing" as const };
        if (event.rows[0].status !== "needs_attribution_review") return { kind: "closed" as const };
        if (decision === "click") {
          const touchpoint = await client.query<{
            id: string;
            message_id: string;
            ctwa_clid: string;
          }>(
            `SELECT id::text,message_id::text,ctwa_clid FROM public.marketing_touchpoints
              WHERE tenant_id=$1 AND contact_id=$2 AND id=$3 AND ctwa_clid IS NOT NULL`,
            [access.dealerId, event.rows[0].contact_id, touchpointId],
          );
          if (!touchpoint.rows[0]) return { kind: "invalid_source" as const };
          await client.query(
            `UPDATE public.capi_events
                SET source_message_id=$3,touchpoint_id=$4,attribution_status='human_reviewed_click',
                    attribution_review_reason=NULL,attribution_review_note=$5,attribution_reviewed_by=$6,
                    attribution_reviewed_at=now(),status='pending',
                    payload_sent=jsonb_set(payload_sent,'{data,0,user_data,ctwa_clid}',to_jsonb($7::text),true),
                    updated_at=now()
              WHERE dealer_id=$1 AND id=$2`,
            [
              access.dealerId,
              eventId,
              touchpoint.rows[0].message_id,
              touchpoint.rows[0].id,
              note,
              access.user.id,
              touchpoint.rows[0].ctwa_clid,
            ],
          );
        } else {
          const sourceMessage = await client.query<{ id: string }>(
            `SELECT m.id::text AS id FROM public.messages m
              JOIN public.conversations cv ON cv.id=m.conversation_id AND cv.tenant_id=m.tenant_id
              LEFT JOIN public.marketing_touchpoints tp ON tp.tenant_id=m.tenant_id AND tp.message_id=m.id
             WHERE m.tenant_id=$1 AND cv.contact_id=$2 AND m.id=$3 AND m.direction='inbound'
               AND tp.id IS NULL`,
            [access.dealerId, event.rows[0].contact_id, sourceMessageId],
          );
          if (!sourceMessage.rows[0]) return { kind: "invalid_source" as const };
          await client.query(
            `UPDATE public.capi_events
                SET source_message_id=$5,touchpoint_id=NULL,attribution_status='human_reviewed_organic',
                    attribution_review_reason=NULL,attribution_review_note=$3,attribution_reviewed_by=$4,
                    attribution_reviewed_at=now(),status='skipped_no_attribution',
                    payload_sent=payload_sent #- '{data,0,user_data,ctwa_clid}',updated_at=now()
              WHERE dealer_id=$1 AND id=$2`,
            [access.dealerId, eventId, note, access.user.id, sourceMessage.rows[0].id],
          );
        }
        await appendAudit(client, {
          actor: access.user,
          dealerId: access.dealerId,
          category: "settings",
          action: "attribution.reviewed",
          summary:
            decision === "click"
              ? "Se confirmó manualmente el origen publicitario de una señal."
              : "Se confirmó manualmente el origen orgánico de una señal.",
          referenceId: auditReference(request),
          entityId: eventId,
        });
        return {
          kind: "saved" as const,
          status: decision === "click" ? "pending" : "skipped_no_attribution",
        };
      });
      if (result.kind === "missing") {
        response.status(404).json({ error: "No encontramos esa revisión en el dealer." });
        return;
      }
      if (result.kind === "closed") {
        response.status(409).json({ error: "Esta revisión ya fue resuelta." });
        return;
      }
      if (result.kind === "invalid_source") {
        response.status(400).json({ error: "La fuente no pertenece al contacto de este dealer." });
        return;
      }
      response.json({ status: result.status });
    } catch {
      if (!response.headersSent)
        response.status(500).json({ error: "No pudimos guardar la revisión de origen." });
    }
  }
}
