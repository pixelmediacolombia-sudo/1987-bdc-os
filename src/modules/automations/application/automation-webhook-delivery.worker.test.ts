import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import type { Pool } from "pg";
import { Aes256GcmTokenCryptor } from "@/modules/security/infrastructure/aes256-gcm-token.cryptor";
import { AutomationWebhookDeliveryWorker, automationWebhookRetryDelaySeconds, automationWebhookSignature } from "./automation-webhook-delivery.worker";

async function assertWebhookSuppressed(settings: { enabled: boolean; encrypted_signing_secret: string | null; event_types: string[] }, eventType: string): Promise<void> {
  const tenantId = "10000000-0000-4000-8000-000000000001";
  const delivery = {
    id: "20000000-0000-4000-8000-000000000001", tenant_id: tenantId,
    event_id: "30000000-0000-4000-8000-000000000001", event_type: eventType,
    event_snapshot: { eventId: "30000000-0000-4000-8000-000000000001", tenantId, type: eventType },
    attempts: 1, lock_token: "40000000-0000-4000-8000-000000000001",
  };
  let finishedStatus: unknown;
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => { finish = resolve; });
  const client = {
    query: async (sql: string, values?: unknown[]) => {
      if (sql.includes("claim_automation_webhook_deliveries")) return { rows: [delivery] };
      if (sql.includes("automation_webhook_settings WHERE")) return { rows: [settings] };
      if (sql.includes("UPDATE public.automation_webhook_deliveries")) { finishedStatus = values?.[3]; finish(); return { rows: [], rowCount: 1 }; }
      return { rows: [], rowCount: 1 };
    },
    release: () => undefined,
  };
  const pool = {
    query: async () => ({ rows: [{ tenant_id: tenantId }] }),
    connect: async () => client,
  } as unknown as Pool;
  const cryptor = new Aes256GcmTokenCryptor("unit-test encryption key containing more than thirty two bytes");
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => { fetchCalls++; return new Response(null, { status: 202 }); }) as typeof fetch;
  const worker = new AutomationWebhookDeliveryWorker(pool, "http://webhook-receiver:3031/events", "unit-test admin secret with at least thirty two bytes", cryptor, 60_000);
  try {
    await worker.start();
    await finished;
    await worker.stop();
  } finally {
    globalThis.fetch = originalFetch;
    await worker.stop();
  }
  assert.equal(finishedStatus, "suppressed");
  assert.equal(fetchCalls, 0, "suppressed events never reach the HTTP receiver");
}

test("signs the exact JSON body with an SHA-256 HMAC", () => {
  const body = JSON.stringify({ eventId: "event-1", type: "contact.created" });
  const secret = "local-test-signing-secret-with-more-than-32-bytes";
  const expected = "sha256=" + createHmac("sha256", secret).update(body, "utf8").digest("hex");
  assert.equal(automationWebhookSignature(body, secret), expected);
});

test("backs off webhook retries exponentially and caps the wait", () => {
  assert.equal(automationWebhookRetryDelaySeconds(1), 2);
  assert.equal(automationWebhookRetryDelaySeconds(2), 4);
  assert.equal(automationWebhookRetryDelaySeconds(3), 8);
  assert.equal(automationWebhookRetryDelaySeconds(12), 300);
});

test("accepts only local receiver hosts and requires a strong local signing key", () => {
  const pool = {} as Pool;
  const cryptor = new Aes256GcmTokenCryptor("unit-test encryption key containing more than thirty two bytes");
  assert.throws(() => new AutomationWebhookDeliveryWorker(pool, "https://hooks.example.com", "local-test-signing-secret-with-more-than-32-bytes", cryptor), /Docker local/);
  assert.throws(() => new AutomationWebhookDeliveryWorker(pool, "http://webhook-receiver:3031/events", "short", cryptor), /32 bytes/);
  assert.doesNotThrow(() => new AutomationWebhookDeliveryWorker(pool, "http://webhook-receiver:3031/events", "local-test-signing-secret-with-more-than-32-bytes", cryptor));
});

test("suppresses delivery when local webhooks are disabled", async () => {
  await assertWebhookSuppressed({ enabled: false, encrypted_signing_secret: "unused", event_types: ["contact.created"] }, "contact.created");
});

test("suppresses events not selected for the dealer", async () => {
  await assertWebhookSuppressed({ enabled: true, encrypted_signing_secret: "unused", event_types: ["contact.created"] }, "contact.updated");
});
