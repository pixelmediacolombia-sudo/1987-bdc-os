import type { Pool } from "pg";
import { withTenant } from "@/features/identity/infrastructure/persistence/postgres/tenant-transaction";
import {
  assistanceBlock,
  AssistanceConflict,
  type AssistanceMode,
} from "@/modules/conversation-agents/domain/sofia-assistance";

type ContextRow = {
  conversationId: string;
  contactId: string;
  state: string;
  mode: AssistanceMode;
  revision: number;
  consentState: string;
  preferredLanguage: string;
  changedAt: Date | null;
  changedBy: string | null;
  policyVersion: string;
  policyRevision?: number;
  latestInbound: string | null;
  latestInboundId: string | null;
  latestMessageId: string | null;
};

export class SofiaAssistanceRepository {
  constructor(private readonly pool: Pool) {}

  async load(tenantId: string, conversationId: string, advisorId: string | null = null) {
    return withTenant(this.pool, tenantId, async (client) => {
      const row = (
        await client.query<ContextRow>(
          `SELECT cv.id::text AS "conversationId",cv.contact_id::text AS "contactId",cv.state,
        COALESCE(a.mode,'assisted') AS mode,COALESCE(a.revision,0) AS revision,a.changed_at AS "changedAt",u.display_name AS "changedBy",
        c.consent_state AS "consentState",c.preferred_language AS "preferredLanguage",t.policy_version AS "policyVersion",
        COALESCE((SELECT v.version FROM public.dealer_policy_active pa JOIN public.dealer_policy_versions v ON v.tenant_id=pa.tenant_id AND v.id=pa.version_id WHERE pa.tenant_id=cv.tenant_id),0) AS "policyRevision",
        latest.content AS "latestInbound",latest.id::text AS "latestInboundId",
        (SELECT id::text FROM public.messages WHERE tenant_id=cv.tenant_id AND conversation_id=cv.id ORDER BY created_at DESC,id DESC LIMIT 1) AS "latestMessageId"
        FROM public.conversations cv JOIN public.contacts c ON c.id=cv.contact_id AND c.tenant_id=cv.tenant_id
        JOIN public.tenants t ON t.dealer_id=cv.tenant_id
        LEFT JOIN public.conversation_assistance a ON a.tenant_id=cv.tenant_id AND a.conversation_id=cv.id
        LEFT JOIN public.app_users u ON u.id=a.changed_by
        LEFT JOIN LATERAL (SELECT id,content FROM public.messages WHERE tenant_id=cv.tenant_id AND conversation_id=cv.id AND direction='inbound' ORDER BY created_at DESC,id DESC LIMIT 1) latest ON true
        WHERE cv.tenant_id=$1 AND cv.id=$2 AND ($3::uuid IS NULL OR cv.assigned_user_id=$3) FOR SHARE OF cv`,
          [tenantId, conversationId, advisorId],
        )
      ).rows[0];
      if (!row) return null;
      const facts = (
        await client.query<{ key: string; value: string; observedAt: Date }>(
          `SELECT DISTINCT ON(key) key,value,observed_at AS "observedAt" FROM public.facts WHERE tenant_id=$1 AND contact_id=$2 AND active=true ORDER BY key,observed_at DESC`,
          [tenantId, row.contactId],
        )
      ).rows;
      const objectives = (
        await client.query<{
          objectiveType: string;
          asked: boolean;
          answered: boolean;
          skipped: boolean;
        }>(
          `SELECT objective_type AS "objectiveType",asked,answered,skipped FROM public.objectives WHERE tenant_id=$1 AND contact_id=$2 ORDER BY objective_type`,
          [tenantId, row.contactId],
        )
      ).rows;
      return {
        ...row,
        blockReason: assistanceBlock({ ...row, latestInbound: row.latestInbound ?? "" }),
        facts,
        objectives,
      };
    });
  }

  async setMode(
    tenantId: string,
    conversationId: string,
    userId: string,
    advisorId: string | null,
    mode: AssistanceMode,
    revision: number,
  ) {
    return withTenant(this.pool, tenantId, async (client) => {
      const cv = (
        await client.query<{ contactId: string; consentState: string }>(
          `SELECT cv.contact_id::text AS "contactId",c.consent_state AS "consentState" FROM public.conversations cv JOIN public.contacts c ON c.tenant_id=cv.tenant_id AND c.id=cv.contact_id WHERE cv.tenant_id=$1 AND cv.id=$2 AND ($3::uuid IS NULL OR cv.assigned_user_id=$3)`,
          [tenantId, conversationId, advisorId],
        )
      ).rows[0];
      if (!cv) return false;
      // Serialize with the final automatic send guard. A completed takeover wins over later sends.
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
        `sofia:${tenantId}:${cv.contactId}`,
      ]);
      const locked = await client.query(
        "SELECT id FROM public.conversations WHERE tenant_id=$1 AND id=$2 AND ($3::uuid IS NULL OR assigned_user_id=$3) FOR UPDATE",
        [tenantId, conversationId, advisorId],
      );
      if (!locked.rowCount) return false;
      const state = (
        await client.query<{ revision: number; mode: AssistanceMode }>(
          "SELECT revision,mode FROM public.conversation_assistance WHERE tenant_id=$1 AND conversation_id=$2",
          [tenantId, conversationId],
        )
      ).rows[0];
      if ((state?.revision ?? 0) !== revision)
        throw new AssistanceConflict(
          "La atención cambió. Actualiza el contexto antes de continuar.",
        );
      const current = (
        await client.query<{ consent_state: string }>(
          "SELECT consent_state FROM public.contacts WHERE tenant_id=$1 AND id=$2",
          [tenantId, cv.contactId],
        )
      ).rows[0];
      const latest = (
        await client.query<{ content: string }>(
          "SELECT content FROM public.messages WHERE tenant_id=$1 AND conversation_id=$2 AND direction='inbound' ORDER BY created_at DESC,id DESC LIMIT 1",
          [tenantId, conversationId],
        )
      ).rows[0];
      if (
        mode === "assisted" &&
        assistanceBlock({
          consentState: current?.consent_state ?? "denied",
          mode: "assisted",
          state: "open",
          latestInbound: latest?.content,
        }) === "opt_out"
      )
        throw new AssistanceConflict(
          "El contacto solicitó la baja. No se puede reactivar SofIA desde aquí.",
        );
      await client.query(
        `INSERT INTO public.conversation_assistance(tenant_id,conversation_id,mode,changed_by) VALUES($1,$2,$3,$4)
        ON CONFLICT(tenant_id,conversation_id) DO UPDATE SET mode=EXCLUDED.mode,revision=conversation_assistance.revision+1,changed_by=EXCLUDED.changed_by,changed_at=now()`,
        [tenantId, conversationId, mode, userId],
      );
      if (mode === "human")
        await client.query(
          "UPDATE public.automation_message_deliveries SET status='suppressed',last_error='human_took_over' WHERE tenant_id=$1 AND conversation_id=$2 AND status='pending'",
          [tenantId, conversationId],
        );
      return true;
    });
  }
}
export type SofiaAssistanceContext = NonNullable<
  Awaited<ReturnType<SofiaAssistanceRepository["load"]>>
>;

export function sameAssistanceContext(
  left: SofiaAssistanceContext,
  right: SofiaAssistanceContext,
): boolean {
  return (
    left.policyRevision === right.policyRevision &&
    left.preferredLanguage === right.preferredLanguage &&
    left.latestMessageId === right.latestMessageId &&
    left.policyVersion === right.policyVersion &&
    left.revision === right.revision &&
    left.state === right.state &&
    left.consentState === right.consentState &&
    left.latestInboundId === right.latestInboundId &&
    JSON.stringify(left.facts) === JSON.stringify(right.facts) &&
    JSON.stringify(left.objectives) === JSON.stringify(right.objectives)
  );
}
