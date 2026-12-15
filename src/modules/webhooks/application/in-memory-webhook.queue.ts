import { createHash } from "node:crypto";
import { safeErrorLabel } from "@/infrastructure/logging/safe-error";
import type { WebhookQueuePort } from "@/modules/webhooks/application/ports/webhook-queue.port";

/**
 * Keeps the HTTP ACK independent from processing and collapses identical
 * deliveries while they are in flight. PostgreSQL remains the durable
 * idempotency boundary for retries after this process has finished.
 */
export class InMemoryWebhookQueue implements WebhookQueuePort {
  private readonly inFlight = new Set<string>();

  enqueue(rawBody: Buffer, _signature: string, task: () => Promise<void>): boolean {
    const key = createHash("sha256").update(rawBody).digest("hex");
    if (this.inFlight.has(key)) return false;

    this.inFlight.add(key);
    setImmediate(() => {
      void task()
        .catch((error: unknown) => {
          console.error("Meta webhook background processing failed", safeErrorLabel(error));
        })
        .finally(() => this.inFlight.delete(key));
    });
    return true;
  }

  async start(): Promise<void> {}

  async stop(): Promise<void> {}
}
