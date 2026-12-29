import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer, type Server } from "node:http";
import test from "node:test";
import type { Pool } from "pg";
import { Aes256GcmTokenCryptor } from "@/modules/security/infrastructure/aes256-gcm-token.cryptor";
import {
  AutomationWebhookDeliveryWorker,
  automationWebhookRetryDelaySeconds,
  automationWebhookSignature,
} from "./automation-webhook-delivery.worker";

async function assertWebhookSuppressed(
  settings: { enabled: boolean; encrypted_signing_secret: string | null; event_types: string[] },
  eventType: string,
): Promise<void> {
  const tenantId = "10000000-0000-4000-8000-000000000001";
  const delivery = {
    id: "20000000-0000-4000-8000-000000000001",
    tenant_id: tenantId,
    event_id: "30000000-0000-4000-8000-000000000001",
    event_type: eventType,
    event_snapshot: { eventId: "30000000-0000-4000-8000-000000000001", tenantId, type: eventType },
    attempts: 1,
    lock_token: "40000000-0000-4000-8000-000000000001",
  };
  let finishedStatus: unknown;
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const client = {
    query: async (sql: string, values?: unknown[]) => {
      if (sql.includes("claim_automation_webhook_deliveries")) return { rows: [delivery] };
      if (sql.includes("automation_webhook_settings WHERE")) return { rows: [settings] };
      if (sql.includes("UPDATE public.automation_webhook_deliveries")) {
        finishedStatus = values?.[3];
        finish();
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    },
    release: () => undefined,
  };
  const pool = {
    query: async () => ({ rows: [{ tenant_id: tenantId }] }),
    connect: async () => client,
  } as unknown as Pool;
  const cryptor = new Aes256GcmTokenCryptor(
    "unit-test encryption key containing more than thirty two bytes",
  );
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls++;
    return new Response(null, { status: 202 });
  }) as typeof fetch;
  const worker = new AutomationWebhookDeliveryWorker(
    pool,
    "http://webhook-receiver:3031/events",
    "unit-test admin secret with at least thirty two bytes",
    cryptor,
    60_000,
  );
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
  const cryptor = new Aes256GcmTokenCryptor(
    "unit-test encryption key containing more than thirty two bytes",
  );
  assert.throws(
    () =>
      new AutomationWebhookDeliveryWorker(
        pool,
        "https://hooks.example.com",
        "local-test-signing-secret-with-more-than-32-bytes",
        cryptor,
      ),
    /Docker local/,
  );
  assert.throws(
    () =>
      new AutomationWebhookDeliveryWorker(
        pool,
        "http://webhook-receiver:3031/events",
        "short",
        cryptor,
      ),
    /32 bytes/,
  );
  assert.doesNotThrow(
    () =>
      new AutomationWebhookDeliveryWorker(
        pool,
        "http://webhook-receiver:3031/events",
        "local-test-signing-secret-with-more-than-32-bytes",
        cryptor,
      ),
  );
});

test("suppresses delivery when local webhooks are disabled", async () => {
  await assertWebhookSuppressed(
    { enabled: false, encrypted_signing_secret: "unused", event_types: ["contact.created"] },
    "contact.created",
  );
});

test("suppresses events not selected for the dealer", async () => {
  await assertWebhookSuppressed(
    { enabled: true, encrypted_signing_secret: "unused", event_types: ["contact.created"] },
    "contact.updated",
  );
});

test("does not follow redirects returned by the local webhook receiver", async () => {
  const tenantId = "10000000-0000-4000-8000-000000000001";
  const delivery = {
    id: "20000000-0000-4000-8000-000000000001",
    tenant_id: tenantId,
    event_id: "30000000-0000-4000-8000-000000000001",
    event_type: "contact.created",
    event_snapshot: {
      eventId: "30000000-0000-4000-8000-000000000001",
      tenantId,
      type: "contact.created",
    },
    attempts: 1,
    lock_token: "40000000-0000-4000-8000-000000000001",
  };
  const cryptor = new Aes256GcmTokenCryptor(
    "unit-test encryption key containing more than thirty two bytes",
  );
  const signingSecret = "local-test-signing-secret-with-more-than-32-bytes";
  let redirectRequests = 0;
  const redirectTarget = createServer((_request, response) => {
    redirectRequests++;
    response.writeHead(202).end();
  });
  const redirectPort = await listen(redirectTarget);
  const receiver = createServer((request, response) => {
    if (request.url === "/configure") {
      response.writeHead(200).end();
      return;
    }
    response.writeHead(302, { location: `http://127.0.0.1:${redirectPort}/leak` }).end();
  });
  const receiverPort = await listen(receiver);
  let finishedStatus: unknown;
  let finishedResponseStatus: unknown;
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const client = {
    query: async (sql: string, values?: unknown[]) => {
      if (sql.includes("claim_automation_webhook_deliveries")) return { rows: [delivery] };
      if (sql.includes("automation_webhook_settings WHERE"))
        return {
          rows: [
            {
              enabled: true,
              receiver_url: `http://127.0.0.1:${receiverPort}/events`,
              encrypted_signing_secret: cryptor.encrypt(signingSecret),
              event_types: ["contact.created"],
            },
          ],
        };
      if (sql.includes("UPDATE public.automation_webhook_deliveries")) {
        finishedStatus = values?.[3];
        finishedResponseStatus = values?.[4];
        finish();
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    },
    release: () => undefined,
  };
  const pool = {
    query: async () => ({ rows: [{ tenant_id: tenantId }] }),
    connect: async () => client,
  } as unknown as Pool;
  const worker = new AutomationWebhookDeliveryWorker(
    pool,
    `http://127.0.0.1:${receiverPort}/events`,
    "unit-test admin secret with at least thirty two bytes",
    cryptor,
    60_000,
  );
  try {
    await worker.start();
    await finished;
    await worker.stop();
  } finally {
    await worker.stop();
    await close(receiver);
    await close(redirectTarget);
  }
  assert.equal(finishedStatus, "failed");
  assert.equal(finishedResponseStatus, 302);
  assert.equal(
    redirectRequests,
    0,
    "a redirect must not forward event data outside the configured local receiver",
  );
});

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return (server.address() as import("node:net").AddressInfo).port;
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
}
