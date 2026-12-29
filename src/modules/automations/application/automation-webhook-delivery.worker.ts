import { createHmac } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { safeErrorLabel } from "@/infrastructure/logging/safe-error";
import type { SecretCryptor } from "@/modules/security/application/secret-cryptor.port";

type WebhookDeliveryRow = {
  id: string;
  tenant_id: string;
  event_id: string;
  event_type: string;
  event_snapshot: unknown;
  attempts: number;
  lock_token: string;
};
type WebhookSettingsRow = {
  enabled: boolean;
  receiver_url: string;
  encrypted_signing_secret: string | null;
  event_types: string[];
};

const BATCH_SIZE = 10;
const LEASE_SECONDS = 30;
const MAX_ATTEMPTS = 6;
const REQUEST_TIMEOUT_MS = 5_000;

export class AutomationWebhookDeliveryWorker {
  private timer: NodeJS.Timeout | undefined;
  private activePoll: Promise<void> | undefined;
  private stopped = true;
  private readonly receiver: URL;

  constructor(
    private readonly pool: Pool,
    receiverUrl: string,
    private readonly adminSecret: string,
    private readonly cryptor: SecretCryptor,
    private readonly pollMs = 1000,
  ) {
    this.receiver = new URL(receiverUrl);
    if (
      this.receiver.protocol !== "http:" ||
      !["webhook-receiver", "127.0.0.1", "localhost"].includes(this.receiver.hostname)
    ) {
      throw new Error("El receptor local de webhooks debe estar en el servicio Docker local.");
    }
    if (Buffer.byteLength(adminSecret, "utf8") < 32)
      throw new Error("El secreto local de webhooks debe tener al menos 32 bytes.");
  }

  async start(): Promise<void> {
    if (!this.stopped) return;
    this.stopped = false;
    void this.runOnce().catch((error) =>
      console.error("[Automations] webhook poll failed", safeError(error)),
    );
    this.timer = setInterval(() => {
      void this.runOnce().catch((error) =>
        console.error("[Automations] webhook poll failed", safeError(error)),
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
      "SELECT tenant_id::text AS tenant_id FROM public.list_automation_webhook_tenant_ids() AS tenants(tenant_id)",
    );
    for (const { tenant_id: tenantId } of tenants.rows) {
      if (this.stopped) return;
      const deliveries = await withTenant(
        this.pool,
        tenantId,
        async (client) =>
          (
            await client.query<WebhookDeliveryRow>(
              "SELECT * FROM public.claim_automation_webhook_deliveries($1::uuid,$2::integer,$3::integer)",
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

  private async dispatch(delivery: WebhookDeliveryRow): Promise<void> {
    const settings = await withTenant(
      this.pool,
      delivery.tenant_id,
      async (client) =>
        (
          await client.query<WebhookSettingsRow>(
            "SELECT enabled,receiver_url,encrypted_signing_secret,event_types FROM public.automation_webhook_settings WHERE tenant_id=$1::uuid",
            [delivery.tenant_id],
          )
        ).rows[0],
    );
    if (
      !settings?.enabled ||
      !settings.encrypted_signing_secret ||
      !settings.event_types.includes(delivery.event_type)
    ) {
      await this.finish(
        delivery,
        "suppressed",
        undefined,
        "La entrega se omitió porque el dealer no tiene este evento habilitado.",
      );
      return;
    }
    const target = new URL(settings.receiver_url);
    if (
      target.protocol !== "http:" ||
      !["webhook-receiver", "127.0.0.1", "localhost"].includes(target.hostname)
    ) {
      await this.finish(
        delivery,
        "failed",
        undefined,
        "El destino configurado no pertenece al entorno local.",
      );
      return;
    }
    const dealerSecret = this.cryptor.decrypt(settings.encrypted_signing_secret);
    let statusCode: number | undefined;
    let error: string | undefined;
    let retry = false;
    try {
      const registration = await fetch(new URL("/configure", target.origin), {
        method: "POST",
        redirect: "manual",
        headers: { "content-type": "application/json", "x-bdc-config-secret": this.adminSecret },
        body: JSON.stringify({ tenantId: delivery.tenant_id, signingSecret: dealerSecret }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!registration.ok) throw new Error("No se pudo preparar la firma local del dealer.");
      const body = JSON.stringify(delivery.event_snapshot);
      const signature = automationWebhookSignature(body, dealerSecret);
      const response = await fetch(target, {
        method: "POST",
        redirect: "manual",
        headers: {
          "content-type": "application/json",
          "x-bdc-event-id": delivery.event_id,
          "x-bdc-event-type": delivery.event_type,
          "x-bdc-delivery-id": delivery.id,
          "x-bdc-idempotency-key": delivery.tenant_id + ":" + delivery.event_id,
          "x-bdc-signature": signature,
        },
        body,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      statusCode = response.status;
      if (response.ok) {
        await this.finish(delivery, "sent", statusCode);
        return;
      }
      retry = statusCode === 429 || statusCode >= 500;
      error = "El receptor respondió HTTP " + statusCode + ".";
    } catch (cause) {
      retry = true;
      error = safeError(cause);
    }

    const terminal = !retry || delivery.attempts >= MAX_ATTEMPTS;
    await this.finish(
      delivery,
      terminal ? "failed" : "pending",
      statusCode,
      error,
      terminal ? undefined : automationWebhookRetryDelaySeconds(delivery.attempts),
    );
  }

  private async finish(
    delivery: WebhookDeliveryRow,
    status: "sent" | "pending" | "failed" | "suppressed",
    responseStatus?: number,
    error?: string,
    delaySeconds?: number,
  ): Promise<void> {
    await withTenant(this.pool, delivery.tenant_id, async (client) => {
      await client.query(
        `UPDATE public.automation_webhook_deliveries
            SET status=$4,response_status=COALESCE($5,response_status),last_error=$6,
                available_at=CASE WHEN $4='pending' THEN now()+make_interval(secs=>COALESCE($7,0)) ELSE available_at END,
                delivered_at=CASE WHEN $4='sent' THEN now() ELSE delivered_at END,
                lock_token=NULL,locked_at=NULL,updated_at=now()
          WHERE tenant_id=$1::uuid AND id=$2::uuid AND status='processing' AND lock_token=$3::uuid`,
        [
          delivery.tenant_id,
          delivery.id,
          delivery.lock_token,
          status,
          responseStatus ?? null,
          error ?? null,
          delaySeconds ?? null,
        ],
      );
    });
  }
}

export function automationWebhookSignature(body: string, secret: string): string {
  return `sha256=${createHmac("sha256", secret).update(body, "utf8").digest("hex")}`;
}

export function automationWebhookRetryDelaySeconds(attempts: number): number {
  return Math.min(300, Math.max(1, Math.floor(2 ** Math.max(0, attempts))));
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
