import type { SecretCryptor } from "@/modules/security/application/secret-cryptor.port";
import { safeErrorLabel } from "@/infrastructure/logging/safe-error";
import type {
  CapiDeliveryEvent,
  QualificationSignalRepository,
} from "@/modules/control/application/ports/qualification-signal.port";
import {
  MetaCapiProvider,
  QualificationDeliveryError,
} from "@/modules/control/infrastructure/meta-capi.provider";
import type { MetaCapiPayload } from "@/modules/decisions/domain/meta-capi";

const DIAGNOSTIC_LOG_INTERVAL_MS = 60_000;

export class QualificationSignalWorker {
  private timer?: NodeJS.Timeout;
  private running = false;
  private lastDiagnosticLogAt = 0;

  constructor(
    private readonly repository: QualificationSignalRepository,
    private readonly metaProvider: MetaCapiProvider,
    private readonly cryptor: SecretCryptor,
    private readonly nodeEnv: string,
    private readonly pollMs = 5_000,
  ) {}

  async start(): Promise<void> {
    console.info(`[Ticket8.5] Qualification signal worker starting poll_ms=${this.pollMs}`);
    await this.runOnce();
    this.timer = setInterval(() => void this.runOnce(), this.pollMs);
    console.info("[Ticket8.5] Qualification signal worker initialized");
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  async runOnce(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const dealerIds = await this.repository.listDealerIds();
      let capiClaims = 0;
      for (const dealerId of dealerIds) {
        if (await this.processCapi(dealerId)) capiClaims += 1;
      }
      const now = Date.now();
      if (capiClaims > 0 || now - this.lastDiagnosticLogAt >= DIAGNOSTIC_LOG_INTERVAL_MS) {
        console.info(
          `[Ticket8.5] Qualification signal worker cycle dealers_found=${dealerIds.length} capi_claims=${capiClaims}`,
        );
        this.lastDiagnosticLogAt = now;
      }
    } finally {
      this.running = false;
    }
  }

  private async processCapi(dealerId: string): Promise<boolean> {
    const event = await this.repository.claimNextCapiEvent(dealerId);
    if (!event) return false;
    if (!event.datasetId || (!event.accessToken && !event.encryptedAccessToken)) {
      await this.repository.markCapiFailure({
        dealerId,
        eventId: event.eventId,
        error: "Meta CAPI dataset or access token is not configured",
        retryable: false,
      });
      return true;
    }

    try {
      if (this.nodeEnv === "production" && event.testEventCode) {
        throw new QualificationDeliveryError(
          "meta_test_event_code must be null in production",
          400,
        );
      }
      assertAllowedMetaPayload(event.payloadSent);
      const result = await this.metaProvider.send({
        datasetId: event.datasetId,
        accessToken: event.accessToken ?? this.cryptor.decrypt(event.encryptedAccessToken!),
        payload: event.payloadSent as unknown as MetaCapiPayload,
        ...(this.nodeEnv === "production"
          ? {}
          : event.testEventCode
            ? { testEventCode: event.testEventCode }
            : {}),
      });
      await this.repository.markCapiSent(event.eventId, dealerId, result.fbtraceId);
      console.info(`[Ticket8.5] Meta CAPI sent dealer=${dealerId} event=${event.eventId}`);
    } catch (error) {
      await this.repository.markCapiFailure({
        dealerId,
        eventId: event.eventId,
        error: deliveryMessage(error),
        retryable: isRetryable(error),
        rateLimited: isRateLimited(error),
      });
      console.warn(
        `[Ticket8.5] Meta CAPI delivery failed dealer=${dealerId} event=${event.eventId}`,
      );
    }
    return true;
  }
}

export function assertAllowedMetaPayload(payload: Record<string, unknown>): void {
  const data = Array.isArray(payload.data) ? payload.data[0] : undefined;
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new QualificationDeliveryError("Meta CAPI payload is invalid", 400);
  }
  const custom = (data as Record<string, unknown>).custom_data;
  if (
    !custom ||
    typeof custom !== "object" ||
    Array.isArray(custom) ||
    Object.keys(custom).some(
      (key) => !["dealer", "objectives_answered", "lead_source"].includes(key),
    )
  ) {
    throw new QualificationDeliveryError("Meta CAPI payload includes unsupported custom data", 400);
  }
  const user = (data as Record<string, unknown>).user_data;
  if (
    !user ||
    typeof user !== "object" ||
    Array.isArray(user) ||
    Object.keys(user).some((key) => !["external_id", "ph", "em", "ctwa_clid"].includes(key))
  ) {
    throw new QualificationDeliveryError("Meta CAPI payload includes unsupported user data", 400);
  }
}

function isRetryable(error: unknown): boolean {
  return error instanceof QualificationDeliveryError && error.status === 429;
}

function isRateLimited(error: unknown): boolean {
  return error instanceof QualificationDeliveryError ? error.rateLimited : false;
}

function deliveryMessage(error: unknown): string {
  if (
    !(error instanceof QualificationDeliveryError) ||
    error.status === undefined ||
    error.status >= 500
  )
    return "delivery_outcome_unknown";
  return safeErrorLabel(error);
}
