import type { Request, Response } from "express";
import type { Pool, PoolClient } from "pg";
import {
  isTenantAdvisor,
  isTenantManager,
} from "@/features/identity/application/tenant-membership.service";
import type { IdentityUser } from "@/features/identity/presentation/http/routes/route-helpers";
import {
  COMMERCIAL_QUALIFICATION_RULE_VERSION,
  evaluateCommercialQualification,
  type CommercialRejectionReason,
  type PurchaseWindow,
} from "@/modules/control/domain/commercial-qualification";
import { UUID, auditContact, dealerUser, isMember, withTenant } from "../contacts.route-helpers";

type Scope = {
  contactId: string;
  phone: string | null;
  email: string | null;
  channel: string;
  assignedUserId: string | null;
};
type Policy = { version: string; requireBdcReview: boolean };
type QualificationRow = {
  status: string;
  reasonCode: string;
  ruleVersion: string;
  policyVersion: string;
  sourceMessageId: string;
  specificRequest: string;
  purchaseWindow: PurchaseWindow;
  intentConfirmed: boolean;
  contactReachable: boolean;
  bdcReviewedBy: string | null;
  bdcReviewedAt: Date | null;
  rejectionReason: CommercialRejectionReason | null;
  revision: number;
  updatedAt: Date;
};

const WINDOWS = new Set(["this_week", "this_month", "later", "unknown"]);
const REJECTIONS = new Set(["buyer_declined", "not_in_market", "invalid_request"]);

export class CommercialQualificationController {
  constructor(private readonly pool: Pool) {}

  async get(request: Request, response: Response): Promise<void> {
    try {
      const access = await this.access(request, response);
      if (!access) return;
      const data = await withTenant(this.pool, access.dealerId, async (client) => {
        const scope = await this.scope(client, access.dealerId, access.conversationId);
        if (!scope || (access.advisorId && scope.assignedUserId !== access.advisorId))
          return undefined;
        const policy = await this.policy(client, access.dealerId);
        const current = await this.current(client, access.dealerId, scope.contactId);
        const history = await client.query<{
          revision: number;
          status: string;
          reasonCode: string;
          ruleVersion: string;
          policyVersion: string;
          sourceMessageId: string;
          actorName: string | null;
          createdAt: Date;
        }>(
          `SELECT h.revision,h.status,h.reason_code AS "reasonCode",h.rule_version AS "ruleVersion",
                   h.policy_version AS "policyVersion",h.source_message_id::text AS "sourceMessageId",
                   u.display_name AS "actorName",h.created_at AS "createdAt"
              FROM public.commercial_qualification_history h
              LEFT JOIN public.app_users u ON u.id=h.actor_user_id
             WHERE h.tenant_id=$1 AND h.contact_id=$2 ORDER BY h.revision DESC LIMIT 20`,
          [access.dealerId, scope.contactId],
        );
        return {
          qualification: current,
          policy,
          history: history.rows,
          contactReachable: Boolean(
            scope.phone || scope.email || scope.channel.toLowerCase() === "whatsapp",
          ),
        };
      });
      if (!data) {
        response
          .status(404)
          .json({ error: "No encontramos la conversación asignada en este dealer." });
        return;
      }
      response.json(data);
    } catch {
      if (!response.headersSent)
        response.status(500).json({ error: "No pudimos cargar la calificación comercial." });
    }
  }

  async update(request: Request, response: Response): Promise<void> {
    try {
      const access = await this.access(request, response);
      if (!access) return;
      const body =
        request.body && typeof request.body === "object" && !Array.isArray(request.body)
          ? (request.body as Record<string, unknown>)
          : undefined;
      const sourceMessageId = body?.sourceMessageId;
      const specificRequest =
        typeof body?.specificRequest === "string"
          ? body.specificRequest.trim().replace(/\s+/g, " ")
          : "";
      const purchaseWindow = body?.purchaseWindow;
      const intentConfirmed = body?.intentConfirmed;
      const bdcReviewed = body?.bdcReviewed;
      const rejectionReason = body?.rejectionReason ?? null;
      if (
        !body ||
        Object.keys(body).some(
          (key) =>
            ![
              "sourceMessageId",
              "specificRequest",
              "purchaseWindow",
              "intentConfirmed",
              "bdcReviewed",
              "rejectionReason",
            ].includes(key),
        ) ||
        typeof sourceMessageId !== "string" ||
        !UUID.test(sourceMessageId) ||
        specificRequest.length > 160 ||
        typeof purchaseWindow !== "string" ||
        !WINDOWS.has(purchaseWindow) ||
        typeof intentConfirmed !== "boolean" ||
        typeof bdcReviewed !== "boolean" ||
        (rejectionReason !== null &&
          (typeof rejectionReason !== "string" || !REJECTIONS.has(rejectionReason))) ||
        (rejectionReason !== null && !bdcReviewed)
      ) {
        response.status(400).json({
          error: "Revisa el mensaje, la petición, el plazo, la intención y la decisión BDC.",
        });
        return;
      }
      const result = await withTenant(this.pool, access.dealerId, async (client) => {
        const scope = await this.scope(client, access.dealerId, access.conversationId, true);
        if (!scope || (access.advisorId && scope.assignedUserId !== access.advisorId))
          return { kind: "missing" as const };
        const source = await client.query<{ created_at: Date }>(
          `SELECT m.created_at FROM public.messages m
            WHERE m.id=$1 AND m.tenant_id=$2 AND m.conversation_id=$3 AND m.direction='inbound'`,
          [sourceMessageId, access.dealerId, access.conversationId],
        );
        if (!source.rows[0]) return { kind: "source" as const };
        const policy = await this.policy(client, access.dealerId);
        const contactReachable = Boolean(
          scope.phone || scope.email || scope.channel.toLowerCase() === "whatsapp",
        );
        const decision = evaluateCommercialQualification(
          {
            contactReachable,
            specificRequest,
            purchaseWindow: purchaseWindow as PurchaseWindow,
            intentConfirmed,
            bdcReviewed,
            ...(rejectionReason
              ? { rejectionReason: rejectionReason as CommercialRejectionReason }
              : {}),
          },
          policy,
        );
        const current = await this.current(client, access.dealerId, scope.contactId);
        if (
          current?.status === "high_potential" &&
          decision.status === "ready_to_advance" &&
          current.sourceMessageId !== sourceMessageId
        )
          return { kind: "source_changed" as const };
        if (policy.requireBdcReview && decision.status === "ready_to_advance") {
          const reply = await client.query(
            `SELECT 1 FROM public.messages
              WHERE tenant_id=$1 AND conversation_id=$2 AND direction='outbound'
                AND sender_user_id IS NOT NULL AND status='sent' AND created_at >= $3
              LIMIT 1`,
            [access.dealerId, access.conversationId, source.rows[0].created_at],
          );
          if (!reply.rowCount) return { kind: "human_reply_missing" as const };
        }
        const reviewerId = bdcReviewed ? access.user.id : null;
        const changed =
          !current ||
          current.status !== decision.status ||
          current.reasonCode !== decision.reason ||
          current.ruleVersion !== COMMERCIAL_QUALIFICATION_RULE_VERSION ||
          current.policyVersion !== policy.version ||
          current.sourceMessageId !== sourceMessageId ||
          current.specificRequest !== specificRequest ||
          current.purchaseWindow !== purchaseWindow ||
          current.intentConfirmed !== intentConfirmed ||
          current.contactReachable !== contactReachable ||
          Boolean(current.bdcReviewedBy) !== bdcReviewed ||
          current.rejectionReason !== rejectionReason;
        if (!changed) return { kind: "saved" as const, qualification: current, replayed: true };
        const revision = (current?.revision ?? 0) + 1;
        const values = [
          access.dealerId,
          scope.contactId,
          decision.status,
          decision.reason,
          COMMERCIAL_QUALIFICATION_RULE_VERSION,
          policy.version,
          sourceMessageId,
          specificRequest,
          purchaseWindow,
          intentConfirmed,
          contactReachable,
          reviewerId,
          rejectionReason,
          revision,
        ];
        const updated = await client.query<QualificationRow>(
          `INSERT INTO public.commercial_qualification AS q
             (tenant_id,contact_id,status,reason_code,rule_version,policy_version,source_message_id,
              specific_request,purchase_window,intent_confirmed,contact_reachable,bdc_reviewed_by,
              bdc_reviewed_at,rejection_reason,revision)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,CASE WHEN $12::uuid IS NULL THEN NULL ELSE now() END,$13,$14)
           ON CONFLICT (tenant_id,contact_id) DO UPDATE SET
             status=EXCLUDED.status,reason_code=EXCLUDED.reason_code,rule_version=EXCLUDED.rule_version,
             policy_version=EXCLUDED.policy_version,source_message_id=EXCLUDED.source_message_id,
             specific_request=EXCLUDED.specific_request,purchase_window=EXCLUDED.purchase_window,
             intent_confirmed=EXCLUDED.intent_confirmed,contact_reachable=EXCLUDED.contact_reachable,
             bdc_reviewed_by=EXCLUDED.bdc_reviewed_by,bdc_reviewed_at=EXCLUDED.bdc_reviewed_at,
             rejection_reason=EXCLUDED.rejection_reason,revision=EXCLUDED.revision,updated_at=now()
           RETURNING status,reason_code AS "reasonCode",rule_version AS "ruleVersion",policy_version AS "policyVersion",
             source_message_id::text AS "sourceMessageId",specific_request AS "specificRequest",
             purchase_window AS "purchaseWindow",intent_confirmed AS "intentConfirmed",
             contact_reachable AS "contactReachable",bdc_reviewed_by::text AS "bdcReviewedBy",
             bdc_reviewed_at AS "bdcReviewedAt",rejection_reason AS "rejectionReason",revision,updated_at AS "updatedAt"`,
          values,
        );
        await client.query(
          `INSERT INTO public.commercial_qualification_history
            (tenant_id,contact_id,revision,status,reason_code,rule_version,policy_version,
             source_message_id,specific_request,purchase_window,intent_confirmed,contact_reachable,
             bdc_reviewed_by,rejection_reason,actor_user_id)
           VALUES ($1,$2,$14,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$15)`,
          [...values, access.user.id],
        );
        await auditContact(
          client,
          access.user,
          access.dealerId,
          "commercial_qualification.updated",
          scope.contactId,
          `Calificación comercial: ${decision.status} (${decision.reason}).`,
          request,
        );
        return { kind: "saved" as const, qualification: updated.rows[0]!, replayed: false };
      });
      if (result.kind === "missing") {
        response
          .status(404)
          .json({ error: "No encontramos la conversación asignada en este dealer." });
        return;
      }
      if (result.kind === "source") {
        response
          .status(400)
          .json({ error: "El mensaje de origen no pertenece a esta conversación." });
        return;
      }
      if (result.kind === "source_changed") {
        response
          .status(409)
          .json({ error: "El origen de alto potencial cambió. Revisa el caso antes de avanzar." });
        return;
      }
      if (result.kind === "human_reply_missing") {
        response.status(409).json({
          error:
            "Envía primero una respuesta humana y confirma la entrega antes de marcar listo para avanzar.",
        });
        return;
      }
      response.json({ qualification: result.qualification, replayed: result.replayed });
    } catch {
      if (!response.headersSent)
        response.status(500).json({ error: "No pudimos guardar la calificación comercial." });
    }
  }

  private async access(
    request: Request,
    response: Response,
  ): Promise<
    | {
        dealerId: string;
        conversationId: string;
        user: IdentityUser;
        advisorId: string | null;
      }
    | undefined
  > {
    const user = await dealerUser(this.pool, request, response);
    if (!user) return;
    const dealerId = typeof request.query.dealerId === "string" ? request.query.dealerId : "";
    const conversationId =
      typeof request.params.conversationId === "string" ? request.params.conversationId : "";
    if (!UUID.test(dealerId) || !UUID.test(conversationId)) {
      response.status(400).json({ error: "El dealer o la conversación no es válida." });
      return;
    }
    if (!(await isMember(this.pool, user.id, dealerId))) {
      response.status(403).json({ error: "No tienes acceso a este dealer." });
      return;
    }
    const manager = await isTenantManager(this.pool, user.id, dealerId);
    const advisor = !manager && (await isTenantAdvisor(this.pool, user.id, dealerId));
    if (!manager && !advisor) {
      response.status(403).json({ error: "Esta revisión requiere un asesor asignado o gestor." });
      return;
    }
    return { dealerId, conversationId, user, advisorId: advisor ? user.id : null };
  }

  private async scope(
    client: PoolClient,
    dealerId: string,
    conversationId: string,
    lock = false,
  ): Promise<Scope | undefined> {
    const result = await client.query<Scope>(
      `SELECT cv.contact_id::text AS "contactId",c.phone,c.email,cv.channel,
              cv.assigned_user_id::text AS "assignedUserId"
         FROM public.conversations cv JOIN public.contacts c ON c.id=cv.contact_id AND c.tenant_id=cv.tenant_id
        WHERE cv.tenant_id=$1 AND cv.id=$2 ${lock ? "FOR UPDATE OF c" : ""}`,
      [dealerId, conversationId],
    );
    return result.rows[0];
  }

  private async policy(client: PoolClient, dealerId: string): Promise<Policy> {
    const result = await client.query<{
      policy_version: string;
      dealer_version: number | null;
      overrides: { commercialQualification?: { requireBdcReview?: boolean } } | null;
    }>(
      `SELECT t.policy_version,v.version AS dealer_version,v.overrides
          FROM public.tenants t LEFT JOIN public.dealer_policy_active a ON a.tenant_id=t.dealer_id
          LEFT JOIN public.dealer_policy_versions v ON v.id=a.version_id AND v.tenant_id=t.dealer_id
         WHERE t.dealer_id=$1`,
      [dealerId],
    );
    const row = result.rows[0];
    if (!row) throw new Error("Commercial qualification dealer missing");
    return {
      version: row.dealer_version
        ? `${row.policy_version}+dealer-${row.dealer_version}`
        : row.policy_version,
      requireBdcReview: row.overrides?.commercialQualification?.requireBdcReview ?? true,
    };
  }

  private async current(
    client: PoolClient,
    dealerId: string,
    contactId: string,
  ): Promise<QualificationRow | null> {
    const result = await client.query<QualificationRow>(
      `SELECT status,reason_code AS "reasonCode",rule_version AS "ruleVersion",policy_version AS "policyVersion",
              source_message_id::text AS "sourceMessageId",specific_request AS "specificRequest",
              purchase_window AS "purchaseWindow",intent_confirmed AS "intentConfirmed",
              contact_reachable AS "contactReachable",bdc_reviewed_by::text AS "bdcReviewedBy",
              bdc_reviewed_at AS "bdcReviewedAt",rejection_reason AS "rejectionReason",revision,updated_at AS "updatedAt"
         FROM public.commercial_qualification WHERE tenant_id=$1 AND contact_id=$2`,
      [dealerId, contactId],
    );
    return result.rows[0] ?? null;
  }
}
