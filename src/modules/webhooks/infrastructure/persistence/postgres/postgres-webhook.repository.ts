import { isExplicitOptOut } from "@/modules/conversation-agents/domain/sofia-assistance";
import { randomUUID } from "node:crypto";
import { safeErrorLabel } from "@/infrastructure/logging/safe-error";
import type { Pool, PoolClient } from "pg";
import type {
  InboundWebhookEvent,
  HumanInterruption,
  InboundMessage,
} from "@/modules/webhooks/domain/inbound-webhook-event";
import { WebhookTenantNotFoundError } from "@/modules/webhooks/domain/inbound-webhook-event";
import type {
  WebhookProcessResult,
  WebhookStage,
  WebhookStageClaim,
  WebhookRepository,
} from "@/modules/webhooks/application/ports/webhook-repository.port";
import type { OutboundMessageRegistryPort } from "@/modules/control/application/ports/outbound-message-registry.port";

type TenantRow = { tenant_id: string };
type ContactRow = { id: string };
type ConversationRow = { id: string };
type RawWebhookRow = {
  id: string;
  status: WebhookStage;
  suppression_required: boolean;
};

export class PostgresWebhookRepository implements WebhookRepository {
  constructor(
    private readonly pool: Pool,
    private readonly outboundRegistry?: OutboundMessageRegistryPort,
  ) {}

  async process(event: InboundWebhookEvent): Promise<WebhookProcessResult> {
    const client = await this.pool.connect();
    let tenantId: string | undefined;

    try {
      await client.query("BEGIN");
      tenantId = await this.resolveTenant(client, event.accountId);
      await this.setTenantContext(client, tenantId);

      const rawEvent = await client.query<RawWebhookRow>(
        `INSERT INTO public.raw_webhooks
           (tenant_id, external_id, event_type, account_id, signature, payload, status, suppression_required)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'received', false)
         ON CONFLICT (tenant_id, external_id) DO NOTHING
         RETURNING id, status, suppression_required`,
        [
          tenantId,
          event.externalId,
          event.eventType,
          event.accountId,
          event.signature,
          JSON.stringify(event.payload),
        ],
      );

      if (rawEvent.rowCount === 0) {
        const existing = await client.query<RawWebhookRow>(
          `SELECT id, status, suppression_required
             FROM public.raw_webhooks
            WHERE tenant_id = $1 AND external_id = $2
            FOR UPDATE`,
          [tenantId, event.externalId],
        );
        const row = existing.rows[0];
        if (!row) throw new Error("Persisted webhook row was not found after conflict");

        if (row.status !== "failed" && row.status !== "received") {
          await client.query("COMMIT");
          console.info(`Webhook event resumed at stage=${row.status}`);
          return {
            duplicate: true,
            tenantId,
            suppressAi: row.suppression_required,
            stage: row.status,
          };
        }

        await client.query(
          `UPDATE public.raw_webhooks
              SET status = 'received', error_message = NULL, stage_claim = NULL, stage_claimed_at = NULL
            WHERE id = $1`,
          [row.id],
        );
        rawEvent.rows = [row];
      }

      if (event.inboundMessage) {
        await this.persistInboundMessage(client, tenantId, event.inboundMessage);
      }

      const suppressAi = event.humanInterruption
        ? await this.persistHumanInterruption(client, tenantId, event.humanInterruption)
        : undefined;

      const controlTag = event.humanInterruption?.controlTag?.trim().toLowerCase();
      // Keep inbound events in the existing durable `received` stage until
      // the Redis burst buffer acknowledges the downstream handoff.
      const nextStage: WebhookStage =
        controlTag === "stop_ai" && event.contactId
          ? "policy_pending"
          : suppressAi
            ? "policy_applied"
            : event.inboundMessage
              ? "received"
              : "processed";

      await client.query(
        `UPDATE public.raw_webhooks
            SET status = $2,
                suppression_required = $3,
                processed_at = CASE WHEN $2 = 'processed' THEN now() ELSE NULL END,
                error_message = NULL,
                stage_claim = NULL,
                stage_claimed_at = NULL
          WHERE id = $1`,
        [rawEvent.rows[0]?.id, nextStage, suppressAi ?? false],
      );
      await client.query("COMMIT");
      return { duplicate: rawEvent.rowCount === 0, tenantId, suppressAi, stage: nextStage };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      if (tenantId) await this.recordFailedEvent(event, tenantId, error);
      throw error;
    } finally {
      client.release();
    }
  }

  async claimStage(
    input: Omit<WebhookStageClaim, "token">,
  ): Promise<WebhookStageClaim | undefined> {
    const token = randomUUID();
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await this.setTenantContext(client, input.tenantId);
      const result = await client.query(
        `UPDATE public.raw_webhooks
            SET stage_claim = $4, stage_claimed_at = now()
          WHERE tenant_id = $1
            AND external_id = $2
            AND status = $3
            AND (stage_claim IS NULL OR stage_claimed_at < now() - interval '60 seconds')
          RETURNING id`,
        [input.tenantId, input.externalId, input.stage, token],
      );
      await client.query("COMMIT");
      if (result.rowCount !== 1) return undefined;
      return { ...input, token };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async completeStage(input: WebhookStageClaim, nextStage: WebhookStage): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await this.setTenantContext(client, input.tenantId);
      const result = await client.query(
        `UPDATE public.raw_webhooks
            SET status = $5,
                stage_claim = NULL,
                stage_claimed_at = NULL,
                error_message = NULL,
                processed_at = CASE WHEN $5 = 'processed' THEN now() ELSE processed_at END
          WHERE tenant_id = $1
            AND external_id = $2
            AND status = $3
            AND stage_claim = $4`,
        [input.tenantId, input.externalId, input.stage, input.token, nextStage],
      );
      if (result.rowCount !== 1)
        throw new Error(`Webhook stage transition lost for ${input.externalId}`);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async releaseStage(input: WebhookStageClaim): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await this.setTenantContext(client, input.tenantId);
      await client.query(
        `UPDATE public.raw_webhooks
            SET stage_claim = NULL, stage_claimed_at = NULL
          WHERE tenant_id = $1
            AND external_id = $2
            AND status = $3
            AND stage_claim = $4`,
        [input.tenantId, input.externalId, input.stage, input.token],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  private async resolveTenant(client: PoolClient, accountId: string): Promise<string> {
    const result = await client.query<TenantRow>(
      "SELECT public.resolve_meta_tenant_id($1) AS tenant_id",
      [accountId],
    );
    const tenantId = result.rows[0]?.tenant_id;
    if (!tenantId) throw new WebhookTenantNotFoundError(accountId);
    return tenantId;
  }

  private async setTenantContext(client: PoolClient, tenantId: string): Promise<void> {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    await client.query("SELECT set_config('app.automation_origin', 'meta_webhook', true)");
  }

  private async persistInboundMessage(
    client: PoolClient,
    tenantId: string,
    message: InboundMessage,
  ): Promise<void> {
    const contact = await client.query<ContactRow>(
      `INSERT INTO public.contacts AS c
         (tenant_id, provider_contact_id, phone, email, ctwa_clid, ctwa_source_id, ctwa_captured_at, preferred_language, consent_state)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'unknown', 'unknown')
       ON CONFLICT (tenant_id, provider_contact_id) DO UPDATE SET
         phone = COALESCE(EXCLUDED.phone, c.phone),
         email = COALESCE(EXCLUDED.email, c.email),
         ctwa_clid = COALESCE(c.ctwa_clid, EXCLUDED.ctwa_clid),
         ctwa_source_id = COALESCE(c.ctwa_source_id, EXCLUDED.ctwa_source_id),
         ctwa_captured_at = COALESCE(c.ctwa_captured_at, EXCLUDED.ctwa_captured_at),
         updated_at = now()
       RETURNING id`,
      [
        tenantId,
        message.contactId,
        message.phone ?? null,
        message.email ?? null,
        message.ctwaClid ?? null,
        message.ctwaSourceId ?? null,
        message.ctwaCapturedAt ?? null,
      ],
    );

    if (contact.rowCount !== 1 || !contact.rows[0]) {
      throw new Error("Meta contact was not persisted");
    }

    if (isExplicitOptOut(message.providerContent ?? message.content)) {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
        `sofia:${tenantId}:${contact.rows[0].id}`,
      ]);
      await client.query(
        "UPDATE public.contacts SET consent_state='denied' WHERE tenant_id=$1 AND id=$2",
        [tenantId, contact.rows[0].id],
      );
      await client.query(
        "UPDATE public.automation_message_deliveries SET status='suppressed',last_error='opt_out' WHERE tenant_id=$1 AND contact_id=$2 AND status='pending'",
        [tenantId, contact.rows[0].id],
      );
    }

    const conversation = await this.findOrCreateConversation(
      client,
      tenantId,
      contact.rows[0].id,
      message.conversationId ?? `event:${message.externalId}`,
      message.channel,
    );

    const insertedMessage = await client.query<{ id: string }>(
      `INSERT INTO public.messages
         (tenant_id, conversation_id, external_id, direction, sender_type, content, semantic_hash, status,provider_message_id,provider_account_id,provider_recipient_id,provider_attachments,created_at)
       SELECT $1, $2, $3, 'inbound', 'client', $4, $5, 'received',$6,$7,$8,$9::jsonb,COALESCE($10::timestamptz,now())
       WHERE NOT EXISTS (
         SELECT 1 FROM public.messages
         WHERE tenant_id=$1 AND conversation_id=$2 AND external_id=$3 AND direction='inbound'
       )
       ON CONFLICT DO NOTHING RETURNING id::text AS id`,
      [
        tenantId,
        conversation.id,
        message.externalId,
        message.providerContent ?? message.content,
        message.semanticHash,
        message.providerMessageId ?? null,
        message.providerAccountId ?? null,
        message.contactId,
        JSON.stringify(message.attachments ?? []),
        message.providerOccurredAt ?? null,
      ],
    );

    if (message.ctwaClid || message.ctwaSourceId || message.ctwaCampaignId) {
      const messageId =
        insertedMessage.rows[0]?.id ??
        (
          await client.query<{ id: string }>(
            `SELECT id::text AS id FROM public.messages
         WHERE tenant_id=$1 AND conversation_id=$2 AND external_id=$3 AND direction='inbound'
         ORDER BY created_at,id LIMIT 1`,
            [tenantId, conversation.id, message.externalId],
          )
        ).rows[0]?.id;
      if (!messageId) throw new Error("Meta attribution source message was not persisted");
      await client.query(
        `INSERT INTO public.marketing_touchpoints
          (tenant_id, contact_id, conversation_id, message_id, provider_message_id, channel,
           ctwa_clid, ad_id, campaign_id, occurred_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         ON CONFLICT DO NOTHING`,
        [
          tenantId,
          contact.rows[0].id,
          conversation.id,
          messageId,
          message.externalId,
          message.channel.toLowerCase(),
          message.ctwaClid ?? null,
          message.ctwaSourceId ?? null,
          message.ctwaCampaignId ?? null,
          message.providerOccurredAt ?? null,
        ],
      );
    }

    await client.query(
      `UPDATE public.conversations
          SET last_activity = now(),
              state = CASE WHEN state = 'paused' THEN state ELSE 'open' END,
              read_at = CASE WHEN $2 THEN NULL ELSE read_at END,
              read_by_user_id = CASE WHEN $2 THEN NULL ELSE read_by_user_id END
        WHERE id = $1`,
      [conversation.id, insertedMessage.rowCount === 1],
    );
  }

  private async findOrCreateConversation(
    client: PoolClient,
    tenantId: string,
    contactId: string,
    providerConversationId: string,
    channel: string,
  ): Promise<ConversationRow> {
    const normalizedChannel = normalizeConversationChannel(channel);
    // Meta retries can arrive with the same conversation id after a restart or
    // a transient failure. Resolve the provider identity first so a changed
    // contact/channel projection cannot create a second local conversation.
    const byProviderId = await client.query<ConversationRow>(
      `SELECT id
         FROM public.conversations
        WHERE tenant_id = $1 AND provider_conversation_id = $2
        LIMIT 1
        FOR UPDATE`,
      [tenantId, providerConversationId],
    );
    if (byProviderId.rowCount === 1 && byProviderId.rows[0]) return byProviderId.rows[0];

    const existing = await client.query<ConversationRow>(
      `SELECT id
         FROM public.conversations
        WHERE tenant_id = $1 AND contact_id = $2 AND channel = $3 AND (provider_conversation_id IS NULL OR provider_conversation_id = $4)
        ORDER BY last_activity DESC NULLS LAST
        LIMIT 1
        FOR UPDATE`,
      [tenantId, contactId, normalizedChannel, providerConversationId],
    );
    if (existing.rowCount === 1 && existing.rows[0]) return existing.rows[0];

    const created = await client.query<ConversationRow>(
      `INSERT INTO public.conversations
         (tenant_id, contact_id, provider_conversation_id, channel, owner, state, last_activity)
       VALUES ($1, $2, $3, $4, 'meta', 'open', now())
       ON CONFLICT (tenant_id, provider_conversation_id) WHERE provider_conversation_id IS NOT NULL DO NOTHING
       RETURNING id`,
      [tenantId, contactId, providerConversationId, normalizedChannel],
    );
    if (created.rowCount === 1 && created.rows[0]) return created.rows[0];

    const conflicted = await client.query<ConversationRow>(
      `SELECT id
         FROM public.conversations
        WHERE tenant_id = $1 AND provider_conversation_id = $2
        LIMIT 1
        FOR UPDATE`,
      [tenantId, providerConversationId],
    );
    if (conflicted.rowCount === 1 && conflicted.rows[0]) return conflicted.rows[0];
    throw new Error("Meta conversation was not persisted");
  }

  private async persistHumanInterruption(
    client: PoolClient,
    tenantId: string,
    interruption: HumanInterruption,
  ): Promise<boolean> {
    const automationOutbound = Boolean(
      interruption.trigger === "staff_message" &&
      interruption.staffMessage &&
      this.outboundRegistry &&
      (await this.outboundRegistry.wasIssuedBy1987({
        tenantId,
        contactId: interruption.contactId,
        semanticHash: interruption.staffMessage.semanticHash,
        providerMessageId:
          interruption.staffMessage.providerMessageId ?? interruption.staffMessage.externalId,
        content: interruption.staffMessage.content,
      })),
    );
    const contact = await client.query<ContactRow>(
      `INSERT INTO public.contacts AS c
         (tenant_id, provider_contact_id, phone, email, preferred_language, consent_state)
       VALUES ($1, $2, $3, $4, 'unknown', 'unknown')
       ON CONFLICT (tenant_id, provider_contact_id) DO UPDATE SET
         phone = COALESCE(EXCLUDED.phone, c.phone),
         email = COALESCE(EXCLUDED.email, c.email),
         updated_at = now()
       RETURNING id`,
      [
        tenantId,
        interruption.contactId,
        interruption.staffMessage?.phone ?? null,
        interruption.staffMessage?.email ?? null,
      ],
    );
    if (contact.rowCount !== 1 || !contact.rows[0])
      throw new Error("Human interruption contact was not persisted");

    let conversation = await this.findHumanConversation(
      client,
      tenantId,
      contact.rows[0].id,
      interruption.conversationId,
    );

    if (!conversation && interruption.staffMessage) {
      conversation = await this.findOrCreateConversation(
        client,
        tenantId,
        contact.rows[0].id,
        interruption.conversationId ?? `event:${interruption.staffMessage.externalId}`,
        interruption.staffMessage.channel,
      );
    }

    if (conversation && interruption.staffMessage) {
      await client.query(
        `INSERT INTO public.messages
           (tenant_id, conversation_id, external_id, direction, sender_type, content, semantic_hash, status)
         SELECT $1, $2, $3, 'outbound', $4, $5, $6, 'received' WHERE NOT EXISTS(SELECT 1 FROM public.messages WHERE tenant_id=$1 AND conversation_id=$2 AND direction='outbound' AND external_id=$3)
         ON CONFLICT DO NOTHING`,
        [
          tenantId,
          conversation.id,
          interruption.staffMessage.externalId,
          automationOutbound ? "agent" : "staff",
          interruption.staffMessage.content,
          interruption.staffMessage.semanticHash,
        ],
      );
    }

    if (conversation && !automationOutbound) {
      await client.query(
        `UPDATE public.conversations
            SET state = 'paused', owner = $2, last_activity = now()
          WHERE id = $1`,
        [conversation.id, interruption.ownerId ?? "staff"],
      );
    }

    if (!automationOutbound)
      await client.query(
        `INSERT INTO public.decision_logs
         (tenant_id, contact_id, input_version, allowed_actions, selected_action, reason, model_trace)
       VALUES ($1, $2, 'control-v1', '[]'::jsonb, 'pause_ai', $3, $4::jsonb)`,
        [
          tenantId,
          contact.rows[0].id,
          `AI execution cancelled: Human operator took control (Trigger: ${interruption.trigger === "staff_message" ? "Staff Message" : "Control Tag"})`,
          JSON.stringify({
            trigger: interruption.trigger,
            controlTag: interruption.controlTag ?? null,
            conversationId: conversation?.id ?? null,
          }),
        ],
      );
    return !automationOutbound;
  }

  private async findHumanConversation(
    client: PoolClient,
    tenantId: string,
    contactId: string,
    providerConversationId?: string,
  ): Promise<ConversationRow | undefined> {
    const result = await client.query<ConversationRow>(
      `SELECT id
         FROM public.conversations
        WHERE tenant_id = $1
          AND contact_id = $2
          AND ($3::text IS NULL OR provider_conversation_id = $3)
        ORDER BY last_activity DESC NULLS LAST
        LIMIT 1
        FOR UPDATE`,
      [tenantId, contactId, providerConversationId ?? null],
    );
    return result.rows[0];
  }

  private async recordFailedEvent(
    event: InboundWebhookEvent,
    tenantId: string,
    error: unknown,
  ): Promise<void> {
    const failureClient = await this.pool.connect();
    try {
      await failureClient.query("BEGIN");
      await this.setTenantContext(failureClient, tenantId);
      await failureClient.query(
        `INSERT INTO public.raw_webhooks
           (tenant_id, external_id, event_type, account_id, signature, payload, status, error_message)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'failed', $7)
         ON CONFLICT (tenant_id, external_id) DO UPDATE SET
           status = 'failed',
           error_message = EXCLUDED.error_message`,
        [
          tenantId,
          event.externalId,
          event.eventType,
          event.accountId,
          event.signature,
          JSON.stringify(event.payload),
          safeErrorLabel(error),
        ],
      );
      await failureClient.query("COMMIT");
    } catch {
      await failureClient.query("ROLLBACK").catch(() => undefined);
    } finally {
      failureClient.release();
    }
  }
}

function normalizeConversationChannel(channel: string): string {
  const normalized = channel
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "");
  const aliases: Record<string, string> = {
    whatsapp: "whatsapp",
    whatsapp_business: "whatsapp",
    fb: "messenger",
    facebook: "messenger",
    messenger: "messenger",
    facebook_messenger: "messenger",
    fb_messenger: "messenger",
    meta_messenger: "messenger",
    ig: "instagram",
    instagram: "instagram",
    instagram_dm: "instagram",
    instagram_direct: "instagram",
  };
  return aliases[normalized] ?? normalized;
}
