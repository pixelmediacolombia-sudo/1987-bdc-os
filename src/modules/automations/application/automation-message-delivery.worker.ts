import { AssistanceSuppressed } from "@/modules/conversation-agents/domain/sofia-assistance";
import type { Pool, PoolClient } from "pg";
import { safeErrorLabel } from "@/infrastructure/logging/safe-error";
import { MetaGraphApiError } from "@/features/meta/infrastructure/meta-graph-api.client";
import {
  RetryableOutboundMessageError,
  type OutboundMessageChannel,
  type OutboundMessageProviderPort,
} from "@/modules/control/application/ports/outbound-message-sender.port";

const BATCH_SIZE = 10;
const LEASE_SECONDS = 120;

type DeliveryRow = {
  id: string;
  tenant_id: string;
  run_id: string;
  node_id: string;
  conversation_id: string;
  contact_id: string;
  source_message_id: string | null;
  channel: string;
  body: string;
  reference_key: string;
  attempts: number;
  lock_token: string;
};

type DeliveryContext = {
  qa_migration?: boolean;
  conversation_state: string;
  conversation_channel: string;
  consent_state: string;
  provider_contact_id: string | null;
  source_created_at: Date | string | null;
  source_content: string | null;
  newer_inbound: boolean;
  human_outbound: boolean;
};

export class AutomationMessageDeliveryWorker {
  private timer: NodeJS.Timeout | undefined;
  private activePoll: Promise<void> | undefined;
  private stopped = true;

  constructor(
    private readonly pool: Pool,
    private readonly provider: OutboundMessageProviderPort,
    private readonly pollMs = 1000,
  ) {}

  async start(): Promise<void> {
    if (!this.stopped) return;
    this.stopped = false;
    void this.runOnce().catch((error) =>
      console.error("[Automations] delivery poll failed", safeError(error)),
    );
    this.timer = setInterval(() => {
      void this.runOnce().catch((error) =>
        console.error("[Automations] delivery poll failed", safeError(error)),
      );
    }, this.pollMs);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.activePoll?.catch(() => undefined);
  }

  async runOnce(): Promise<void> {
    if (this.activePoll || this.stopped) return this.activePoll;
    this.activePoll = this.pollTenantQueues();
    try {
      await this.activePoll;
    } finally {
      this.activePoll = undefined;
    }
  }

  private async pollTenantQueues(): Promise<void> {
    const tenants = await this.pool.query<{ tenant_id: string }>(
      "SELECT tenant_id::text AS tenant_id FROM public.list_automation_message_tenant_ids() AS tenants(tenant_id)",
    );
    for (const { tenant_id: tenantId } of tenants.rows) {
      if (this.stopped) return;
      const deliveries = await withTenant(
        this.pool,
        tenantId,
        async (client) =>
          (
            await client.query<DeliveryRow>(
              "SELECT * FROM public.claim_automation_message_deliveries($1::uuid,$2::integer,$3::integer)",
              [tenantId, BATCH_SIZE, LEASE_SECONDS],
            )
          ).rows,
      );
      for (const delivery of deliveries) {
        if (this.stopped) return;
        await this.dispatch(delivery);
      }
    }
  }

  private async dispatch(delivery: DeliveryRow): Promise<void> {
    const context = await withTenant(
      this.pool,
      delivery.tenant_id,
      async (client) =>
        (
          await client.query<DeliveryContext>(
            `SELECT EXISTS(SELECT 1 FROM public.automation_runs ar JOIN public.workflow_migration_items mi ON mi.tenant_id=ar.tenant_id AND mi.workflow_id=ar.workflow_id WHERE ar.tenant_id=d.tenant_id AND ar.id=d.run_id) AS qa_migration,cv.state AS conversation_state,lower(cv.channel) AS conversation_channel,ct.consent_state,
              ct.provider_contact_id,src.created_at AS source_created_at,src.content AS source_content,
              EXISTS (SELECT 1 FROM public.messages later WHERE later.tenant_id=cv.tenant_id
                AND later.conversation_id=cv.id AND later.direction='inbound'
                AND later.id<>src.id AND later.created_at>=src.created_at) AS newer_inbound,
              EXISTS (SELECT 1 FROM public.messages human_reply WHERE human_reply.tenant_id=cv.tenant_id
                AND human_reply.conversation_id=cv.id AND human_reply.direction='outbound'
                AND human_reply.sender_type='agent' AND human_reply.status='sent'
                AND human_reply.created_at>=src.created_at) AS human_outbound
         FROM public.automation_message_deliveries d
         JOIN public.conversations cv ON cv.tenant_id=d.tenant_id AND cv.id=d.conversation_id
         JOIN public.contacts ct ON ct.tenant_id=d.tenant_id AND ct.id=d.contact_id
         LEFT JOIN public.messages src ON src.tenant_id=d.tenant_id AND src.conversation_id=d.conversation_id
           AND src.id=d.source_message_id AND src.direction='inbound'
        WHERE d.tenant_id=$1::uuid AND d.id=$2::uuid`,
            [delivery.tenant_id, delivery.id],
          )
        ).rows[0] ?? null,
    );

    const reason = automationMessageDeliverySuppressionReason(delivery, context);
    if (reason) {
      await this.finish(delivery, "suppressed", { error: reason });
      return;
    }

    const channel: OutboundMessageChannel =
      delivery.channel === "messenger"
        ? "FB"
        : delivery.channel === "instagram"
          ? "IG"
          : "WhatsApp";
    let result: { providerMessageId: string; providerStatus?: string };
    try {
      result = await this.provider.send({
        tenantId: delivery.tenant_id,
        conversationId: delivery.conversation_id,
        contactId: context!.provider_contact_id!,
        content: delivery.body,
        channel,
        semanticHash: delivery.reference_key,
        externalId: delivery.reference_key,
      });
    } catch (error) {
      if (error instanceof AssistanceSuppressed) {
        await this.finish(delivery, "suppressed", { error: error.reason });
        return;
      }
      const status = error instanceof MetaGraphApiError ? error.status : undefined;
      const retryable = status === 429 || error instanceof RetryableOutboundMessageError;
      if (retryable && delivery.attempts < 5) {
        const delaySeconds = automationMessageDeliveryRetryDelaySeconds(
          delivery.attempts,
          error instanceof RetryableOutboundMessageError ? error.retryAfterSeconds : undefined,
        );
        await this.finish(delivery, "pending", { error: safeError(error), delaySeconds });
      } else if (error instanceof MetaGraphApiError && (status === undefined || status >= 500)) {
        await this.finish(delivery, "uncertain", { error: safeError(error) });
      } else {
        await this.finish(delivery, "failed", { error: safeError(error) });
      }
      return;
    }
    await this.finish(delivery, "sent", {
      providerMessageId: result.providerMessageId,
      providerStatus: result.providerStatus,
    });
  }

  private async finish(
    delivery: DeliveryRow,
    status: "sent" | "uncertain" | "failed" | "suppressed" | "pending",
    details: {
      providerMessageId?: string;
      providerStatus?: string;
      error?: string;
      delaySeconds?: number;
    },
  ): Promise<void> {
    await withTenant(this.pool, delivery.tenant_id, async (client) => {
      await client.query(
        `UPDATE public.automation_message_deliveries
            SET status=$4,provider_message_id=COALESCE($5,provider_message_id),
                provider_status=CASE WHEN $4='sent' THEN COALESCE($8,'sent') ELSE provider_status END,
                provider_status_at=CASE WHEN $4='sent' THEN now() ELSE provider_status_at END,
                last_error=$6,available_at=CASE WHEN $4='pending' THEN now()+make_interval(secs=>COALESCE($7,0)) ELSE available_at END,
                lock_token=NULL,locked_at=NULL,updated_at=now()
          WHERE tenant_id=$1::uuid AND id=$2::uuid AND status='processing' AND lock_token=$3::uuid`,
        [
          delivery.tenant_id,
          delivery.id,
          delivery.lock_token,
          status,
          details.providerMessageId ?? null,
          details.error ?? null,
          details.delaySeconds ?? null,
          details.providerStatus ?? null,
        ],
      );
    });
  }
}

export function automationMessageDeliveryRetryDelaySeconds(
  attempts: number,
  retryAfterSeconds?: number,
): number {
  const exponential = 15 * 2 ** Math.max(0, attempts - 1);
  const requested = Number.isFinite(retryAfterSeconds)
    ? Math.max(exponential, retryAfterSeconds!)
    : exponential;
  return Math.min(900, Math.max(1, Math.floor(requested)));
}

export function automationMessageDeliverySuppressionReason(
  delivery: Pick<DeliveryRow, "channel" | "source_message_id">,
  context: DeliveryContext | null,
): string | undefined {
  if (context?.qa_migration) return "qa_migration_no_external_delivery";
  if (!context || !delivery.source_message_id || !context.source_created_at)
    return "source_message_unavailable";
  if (context.conversation_state !== "open") return "conversation_closed";
  if (context.conversation_channel !== delivery.channel) return "channel_changed";
  if (!["messenger", "instagram", "whatsapp"].includes(delivery.channel))
    return "unsupported_channel";
  if (context.consent_state !== "granted") return "consent_not_granted";
  if (!context.provider_contact_id || context.provider_contact_id.startsWith("manual:"))
    return "provider_contact_id_unavailable";
  if (context.newer_inbound) return "client_replied_after_trigger";
  if (context.human_outbound) return "human_took_over";
  if (
    /^(?:STOP|SALIR|CANCELAR|BAJA|PARAR|UNSUBSCRIBE|QUIT|END)[.!\s]*$/i.test(
      context.source_content?.trim() ?? "",
    )
  )
    return "opt_out";
  if (Date.now() - new Date(context.source_created_at).getTime() > 24 * 60 * 60 * 1000)
    return "messaging_window_expired";
  return undefined;
}

function safeError(error: unknown): string {
  return safeErrorLabel(error);
}

async function withTenant<T>(
  pool: Pool,
  tenantId: string,
  operation: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id',$1,true)", [tenantId]);
    const result = await operation(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
