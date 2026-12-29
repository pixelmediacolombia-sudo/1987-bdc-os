import type { Request, Response } from "express";
import type { Pool } from "pg";
import {
  isTenantAdvisor,
  isTenantManager,
} from "@/features/identity/application/tenant-membership.service";
import {
  COMMERCIAL_SIGNAL_RULE_VERSION,
  evaluateCommercialSignal,
} from "@/modules/control/domain/commercial-signal-eligibility";
import { UUID, auditContact, dealerUser, isMember, withTenant } from "../contacts.route-helpers";

type Scope = {
  contactId: string;
  assignedUserId: string | null;
  opportunityAssigneeId: string | null;
  opportunityStage: string;
  channel: string;
  consentState: string;
  phone: string | null;
  email: string | null;
};
type Qualification = { status: string; sourceMessageId: string; revision: number };
type Source = { messageId: string; touchpointId: string | null; ctwaClid: string | null };
type Ledger = {
  id: string;
  opportunityId: string;
  status: string;
  reasonCode: string;
  ruleVersion: string;
  sourceMessageId: string | null;
  touchpointId: string | null;
  qualificationRevision: number | null;
  comparedAt: Date;
  emitter: string | null;
  routeVersion: number | null;
  deliveryError: string | null;
  providerAckId: string | null;
};
const SIGNAL_FIELDS = `id::text,opportunity_id::text AS "opportunityId",status,reason_code AS "reasonCode",
  rule_version AS "ruleVersion",source_message_id::text AS "sourceMessageId",
  touchpoint_id::text AS "touchpointId",qualification_revision AS "qualificationRevision",
  compared_at AS "comparedAt",emitter,route_version AS "routeVersion",
  delivery_error AS "deliveryError",provider_ack_id AS "providerAckId"`;

export class CommercialSignalController {
  constructor(private readonly pool: Pool) {}

  async list(request: Request, response: Response): Promise<void> {
    try {
      const user = await dealerUser(this.pool, request, response);
      if (!user) return;
      const dealerId = typeof request.query.dealerId === "string" ? request.query.dealerId : "";
      const conversationId =
        typeof request.params.conversationId === "string" ? request.params.conversationId : "";
      if (!UUID.test(dealerId) || !UUID.test(conversationId)) {
        response.status(400).json({ error: "Selecciona una conversación válida." });
        return;
      }
      if (!(await isMember(this.pool, user.id, dealerId))) {
        response.status(403).json({ error: "No tienes acceso a este dealer." });
        return;
      }
      const manager = await isTenantManager(this.pool, user.id, dealerId);
      const advisor = !manager && (await isTenantAdvisor(this.pool, user.id, dealerId));
      if (!manager && !advisor) {
        response.status(403).json({ error: "No tienes acceso a estas señales." });
        return;
      }
      const result = await withTenant(this.pool, dealerId, async (client) => {
        const conversation = await client.query<{ contactId: string }>(
          `SELECT contact_id::text AS "contactId" FROM public.conversations
             WHERE tenant_id=$1 AND id=$2 AND ($3::uuid IS NULL OR assigned_user_id=$3::uuid)`,
          [dealerId, conversationId, advisor ? user.id : null],
        );
        const contactId = conversation.rows[0]?.contactId;
        if (!contactId) return undefined;
        const signals = await client.query<Ledger>(
          `SELECT l.id::text AS id,${SIGNAL_FIELDS.replace("id::text,", "")}
             FROM public.commercial_signal_ledger l
             JOIN public.opportunities o ON o.id=l.opportunity_id AND o.tenant_id=l.tenant_id
            WHERE l.tenant_id=$1 AND l.contact_id=$2 AND l.event_name='LeadSubmitted'
              AND ($3::uuid IS NULL OR o.assigned_user_id=$3::uuid)
              AND ($3::uuid IS NULL OR EXISTS (SELECT 1 FROM public.messages m
                WHERE m.id=l.source_message_id AND m.tenant_id=l.tenant_id AND m.conversation_id=$4))
            ORDER BY l.created_at DESC LIMIT 100`,
          [dealerId, contactId, advisor ? user.id : null, conversationId],
        );
        return signals.rows;
      });
      if (!result) {
        response.status(404).json({ error: "No encontramos esta conversación asignada." });
        return;
      }
      response.json({ signals: result });
    } catch {
      if (!response.headersSent)
        response.status(500).json({ error: "No pudimos cargar las señales." });
    }
  }

  async compare(request: Request, response: Response): Promise<void> {
    try {
      const user = await dealerUser(this.pool, request, response);
      if (!user) return;
      const dealerId = typeof request.query.dealerId === "string" ? request.query.dealerId : "";
      const conversationId =
        typeof request.params.conversationId === "string" ? request.params.conversationId : "";
      const opportunityId =
        typeof request.body?.opportunityId === "string" ? request.body.opportunityId : "";
      if (
        !UUID.test(dealerId) ||
        !UUID.test(conversationId) ||
        !UUID.test(opportunityId) ||
        !request.body ||
        Object.keys(request.body).some((key) => key !== "opportunityId")
      ) {
        response
          .status(400)
          .json({ error: "Selecciona una oportunidad válida de esta conversación." });
        return;
      }
      if (!(await isMember(this.pool, user.id, dealerId))) {
        response.status(403).json({ error: "No tienes acceso a este dealer." });
        return;
      }
      const manager = await isTenantManager(this.pool, user.id, dealerId);
      const advisor = !manager && (await isTenantAdvisor(this.pool, user.id, dealerId));
      if (!manager && !advisor) {
        response
          .status(403)
          .json({ error: "Esta comparación requiere un asesor asignado o gestor." });
        return;
      }
      const result = await withTenant(this.pool, dealerId, async (client) => {
        const scope = await client.query<Scope>(
          `SELECT cv.contact_id::text AS "contactId",cv.assigned_user_id::text AS "assignedUserId",
                  o.assigned_user_id::text AS "opportunityAssigneeId",o.stage AS "opportunityStage",
                  CASE WHEN lower(cv.channel) IN ('facebook','fb','messenger') THEN 'messenger'
                    WHEN lower(cv.channel) IN ('instagram','ig') THEN 'instagram'
                    ELSE lower(cv.channel) END AS channel,
                  c.consent_state AS "consentState",c.phone,c.email
             FROM public.conversations cv
             JOIN public.contacts c ON c.id=cv.contact_id AND c.tenant_id=cv.tenant_id
             JOIN public.opportunities o ON o.tenant_id=cv.tenant_id AND o.contact_id=cv.contact_id
            WHERE cv.tenant_id=$1 AND cv.id=$2 AND o.id=$3 AND o.archived_at IS NULL
            FOR UPDATE OF o`,
          [dealerId, conversationId, opportunityId],
        );
        const item = scope.rows[0];
        if (
          !item ||
          (advisor &&
            (item.assignedUserId !== user.id ||
              (item.opportunityAssigneeId !== null && item.opportunityAssigneeId !== user.id)))
        )
          return undefined;
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
          `commercial-route:${dealerId}:${item.channel}:LeadSubmitted`,
        ]);
        const qualification = await client.query<Qualification>(
          `SELECT status,source_message_id::text AS "sourceMessageId",revision
             FROM public.commercial_qualification WHERE tenant_id=$1 AND contact_id=$2 FOR SHARE`,
          [dealerId, item.contactId],
        );
        const q = qualification.rows[0];
        const source = q
          ? await client.query<Source>(
              `SELECT m.id::text AS "messageId",tp.id::text AS "touchpointId",tp.ctwa_clid AS "ctwaClid"
             FROM public.messages m
             LEFT JOIN public.marketing_touchpoints tp ON tp.tenant_id=m.tenant_id AND tp.message_id=m.id
            WHERE m.tenant_id=$1 AND m.id=$2 AND m.conversation_id=$3 AND m.direction='inbound'`,
              [dealerId, q.sourceMessageId, conversationId],
            )
          : undefined;
        const origin = source?.rows[0];
        const config = await client.query<{
          meta_dataset_id: string | null;
          encrypted_meta_access_token: string | null;
          meta_capi_enabled: boolean;
        }>(
          `SELECT meta_dataset_id,encrypted_meta_access_token,meta_capi_enabled
             FROM public.tenants WHERE dealer_id=$1`,
          [dealerId],
        );
        const priorQualifiedLead = origin
          ? await client.query(
              `SELECT 1 FROM public.capi_events WHERE dealer_id=$1 AND contact_id=$2
             AND source_message_id=$3 AND event_name='QualifiedLead'
             AND status IN ('pending','sent','failed','abandoned') LIMIT 1`,
              [dealerId, item.contactId, origin.messageId],
            )
          : undefined;
        const meta = config.rows[0];
        const decision = evaluateCommercialSignal({
          opportunityStage: item.opportunityStage,
          qualificationStatus: q?.status ?? null,
          consentState: item.consentState,
          hasVerifiedSource: Boolean(origin?.touchpointId && origin.ctwaClid),
          hasIdentifier: Boolean(item.phone || item.email),
          hasMetaPermission: Boolean(
            meta?.meta_capi_enabled && meta.meta_dataset_id && meta.encrypted_meta_access_token,
          ),
          hasQualifiedLeadForSource: Boolean(priorQualifiedLead?.rowCount),
        });
        const previous = await client.query<Ledger>(
          `SELECT ${SIGNAL_FIELDS}
             FROM public.commercial_signal_ledger
            WHERE tenant_id=$1 AND opportunity_id=$2 AND event_name='LeadSubmitted' FOR UPDATE`,
          [dealerId, opportunityId],
        );
        const current = previous.rows[0];
        if (current && ["sent", "confirmed", "failed"].includes(current.status))
          return { signal: current, replayed: true };
        if (
          current &&
          current.status === decision.status &&
          current.reasonCode === decision.reasonCode &&
          current.sourceMessageId === (origin?.messageId ?? null) &&
          current.touchpointId === (origin?.touchpointId ?? null) &&
          current.qualificationRevision === (q?.revision ?? null)
        )
          return { signal: current, replayed: true };
        const saved = await client.query<Ledger>(
          `INSERT INTO public.commercial_signal_ledger AS ledger
             (tenant_id,opportunity_id,contact_id,source_message_id,touchpoint_id,status,reason_code,
              rule_version,qualification_revision,compared_by,channel)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
           ON CONFLICT (tenant_id,opportunity_id,event_name) DO UPDATE SET
             source_message_id=EXCLUDED.source_message_id,touchpoint_id=EXCLUDED.touchpoint_id,
             status=EXCLUDED.status,reason_code=EXCLUDED.reason_code,rule_version=EXCLUDED.rule_version,
             qualification_revision=EXCLUDED.qualification_revision,compared_by=EXCLUDED.compared_by,
             channel=EXCLUDED.channel,compared_at=now()
           WHERE ledger.status IN ('excluded','pending','compared')
           RETURNING ${SIGNAL_FIELDS}`,
          [
            dealerId,
            opportunityId,
            item.contactId,
            origin?.messageId ?? null,
            origin?.touchpointId ?? null,
            decision.status,
            decision.reasonCode,
            COMMERCIAL_SIGNAL_RULE_VERSION,
            q?.revision ?? null,
            user.id,
            item.channel,
          ],
        );
        const signal = saved.rows[0] ?? current;
        if (!signal) throw new Error("Commercial signal was not persisted");
        await auditContact(
          client,
          user,
          dealerId,
          "commercial_signal.compared",
          item.contactId,
          `Se comparó la señal comercial de la oportunidad ${opportunityId}: ${signal.status} (${signal.reasonCode}).`,
          request,
        );
        return { signal, replayed: false };
      });
      if (!result) {
        response
          .status(404)
          .json({ error: "No encontramos la oportunidad asignada en esta conversación." });
        return;
      }
      response.json({ ...result, deliveryEnabled: false });
    } catch {
      if (!response.headersSent)
        response.status(500).json({ error: "No pudimos comparar la señal comercial." });
    }
  }
}
