import type { Pool } from "pg";
import { withTenant } from "@/features/identity/infrastructure/persistence/postgres/tenant-transaction";
import type {
  OutboundMessageProviderPort,
  OutboundMessageRequest,
  ProviderOutboundMessage,
} from "@/modules/control/application/ports/outbound-message-sender.port";
import {
  assistanceBlock,
  AssistanceSuppressed,
} from "@/modules/conversation-agents/domain/sofia-assistance";

export class SofiaOutboundGuard implements OutboundMessageProviderPort {
  constructor(
    private readonly pool: Pool,
    private readonly provider: OutboundMessageProviderPort,
    private readonly manual = false,
  ) {}

  async send(input: OutboundMessageRequest) {
    // Resolve credentials before holding the database gate; avoid nested pool acquisition.
    const prepared = await this.provider.prepareSend?.(input);
    let acknowledged: ProviderOutboundMessage | undefined;
    try {
      return await withTenant(this.pool, input.tenantId, async (client) => {
        const contact = (
          await client.query<{ id: string }>(
            "SELECT id::text FROM public.contacts WHERE tenant_id=$1 AND (provider_contact_id=$2 OR id::text=$2)",
            [input.tenantId, input.contactId],
          )
        ).rows[0];
        if (!contact) throw new AssistanceSuppressed("contact_missing");
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
          `sofia:${input.tenantId}:${contact.id}`,
        ]);
        const channels =
          input.channel === "FB"
            ? ["messenger", "facebook", "fb"]
            : input.channel === "IG"
              ? ["instagram", "ig"]
              : input.channel === "WhatsApp"
                ? ["whatsapp"]
                : [String(input.channel).toLowerCase()];
        const row = (
          await client.query<{
            consentState: string;
            state: string;
            mode: "human" | "assisted";
            latestInbound: string;
          }>(
            `SELECT c.consent_state AS "consentState",cv.state,COALESCE(a.mode,'assisted') AS mode,
        (SELECT content FROM public.messages WHERE tenant_id=cv.tenant_id AND conversation_id=cv.id AND direction='inbound' ORDER BY created_at DESC,id DESC LIMIT 1) AS "latestInbound"
        FROM public.contacts c JOIN public.conversations cv ON cv.tenant_id=c.tenant_id AND cv.contact_id=c.id
        LEFT JOIN public.conversation_assistance a ON a.tenant_id=cv.tenant_id AND a.conversation_id=cv.id
        WHERE c.tenant_id=$1 AND c.id=$2 AND lower(cv.channel)=ANY($3::text[]) AND ($4::uuid IS NULL OR cv.id=$4) ORDER BY cv.last_activity DESC,cv.id DESC LIMIT 1`,
            [input.tenantId, contact.id, channels, input.conversationId ?? null],
          )
        ).rows[0];
        const reason = row
          ? assistanceBlock({ ...row, mode: this.manual ? "assisted" : row.mode })
          : "conversation_not_open";
        if (reason || (!this.manual && row?.consentState !== "granted"))
          throw new AssistanceSuppressed(reason ?? "consent_not_granted");
        const result = await (prepared ? prepared.send() : this.provider.send(input));
        acknowledged = result;
        return result;
      });
    } catch (error) {
      // This gate only reads. Preserve a known provider acknowledgement if releasing its transaction fails.
      if (acknowledged) return acknowledged;
      await prepared?.onFailure(error);
      throw error;
    }
  }
}
