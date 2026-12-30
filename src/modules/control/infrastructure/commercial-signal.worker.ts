import type { SecretCryptor } from "@/modules/security/application/secret-cryptor.port";
import { safeErrorLabel } from "@/infrastructure/logging/safe-error";
import type { CommercialSignalDeliveryRepository } from "@/modules/control/infrastructure/persistence/postgres/postgres-commercial-signal-delivery.repository";
import {
  MetaCapiProvider,
  QualificationDeliveryError,
} from "@/modules/control/infrastructure/meta-capi.provider";
import { assertAllowedMetaPayload } from "@/modules/control/infrastructure/qualification-signal.worker";

export class CommercialSignalWorker {
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly repository: CommercialSignalDeliveryRepository,
    private readonly provider: MetaCapiProvider,
    private readonly cryptor: SecretCryptor,
    private readonly nodeEnv: string,
    private readonly pollMs = 5_000,
  ) {}

  async start(): Promise<void> {
    await this.runOnce();
    this.timer = setInterval(() => void this.runOnce(), this.pollMs);
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  async runOnce(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      for (const dealerId of await this.repository.listDealerIds()) {
        try {
          for (let processed = 0; processed < 25; processed += 1) {
            if (!(await this.processOne(dealerId))) break;
          }
        } catch (error) {
          console.warn("[CommercialSignal] dealer cycle failed", {
            dealerId,
            error: safeErrorLabel(error),
          });
        }
      }
    } catch (error) {
      console.warn("[CommercialSignal] worker cycle failed", { error: safeErrorLabel(error) });
    } finally {
      this.running = false;
    }
  }

  private async processOne(dealerId: string): Promise<boolean> {
    const delivery = await this.repository.claimNext(dealerId);
    if (!delivery) return false;
    try {
      if (this.nodeEnv === "production" && delivery.testEventCode) {
        throw new QualificationDeliveryError(
          "meta_test_event_code must be null in production",
          400,
        );
      }
      assertAllowedMetaPayload(delivery.payload as unknown as Record<string, unknown>);
      const result = await this.provider.send({
        datasetId: delivery.datasetId,
        accessToken: this.cryptor.decrypt(delivery.encryptedAccessToken),
        payload: delivery.payload,
        ...(this.nodeEnv !== "production" && delivery.testEventCode
          ? { testEventCode: delivery.testEventCode }
          : {}),
      });
      const recorded = await this.repository.markSent(delivery, result.fbtraceId);
      if (!recorded)
        console.warn("[CommercialSignal] stale delivery acknowledgment", {
          dealerId,
          eventId: delivery.id,
        });
    } catch (error) {
      // Only an explicit rate-limit rejection is safe to retry automatically.
      // A transport error, server error or failed acknowledgment write needs reconciliation.
      const retryable = error instanceof QualificationDeliveryError && error.status === 429;
      const uncertain =
        !(error instanceof QualificationDeliveryError) ||
        error.status === undefined ||
        error.status >= 500;
      const errorCode = uncertain
        ? "delivery_outcome_unknown"
        : error instanceof QualificationDeliveryError
          ? `meta_http_${error.status ?? "unknown"}`
          : safeErrorLabel(error);
      const recorded = await this.repository.markFailure(delivery, errorCode, retryable);
      if (!recorded)
        console.warn("[CommercialSignal] stale delivery failure", {
          dealerId,
          eventId: delivery.id,
        });
    }
    return true;
  }
}
