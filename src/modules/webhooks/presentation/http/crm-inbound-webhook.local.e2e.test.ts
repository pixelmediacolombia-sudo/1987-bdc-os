import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import express from "express";
import { Pool } from "pg";
import test from "node:test";
import { ensureTenantRowLevelSecurity } from "@/features/identity/infrastructure/persistence/postgres/tenant-rls.migration";
import { ensureRuntimeRolePrivileges } from "@/infrastructure/database/runtime-role.migration";
import { ensureAutomationEngine } from "@/modules/automations/infrastructure/persistence/postgres/automation-engine.migration";
import { ensureAutomationEventOutbox } from "@/modules/automations/infrastructure/persistence/postgres/automation-event-outbox.migration";
import { ensureAutomationWebhookDeliveries } from "@/modules/automations/infrastructure/persistence/postgres/automation-webhook-deliveries.migration";
import { AutomationEngineWorker } from "@/modules/automations/application/automation-engine.worker";
import {
  AutomationWebhookDeliveryWorker,
  automationWebhookSignature,
} from "@/modules/automations/application/automation-webhook-delivery.worker";
import { Aes256GcmTokenCryptor } from "@/modules/security/infrastructure/aes256-gcm-token.cryptor";
import { ensureCrmInboundWebhookTables } from "@/modules/webhooks/infrastructure/persistence/postgres/crm-inbound-webhooks.migration";
import { createCrmInboundWebhookRouter } from "./crm-inbound-webhook.routes";

const enabled = process.env.CRM_INBOUND_WEBHOOK_E2E === "1" && Boolean(process.env.DATABASE_URL);

test(
  "local inbound webhook authenticates, upserts idempotently, and writes automation events",
  { skip: !enabled },
  async () => {
    const ssl = ["1", "true", "yes"].includes((process.env.PGSSL ?? "").toLowerCase())
      ? { rejectUnauthorized: false }
      : undefined;
    const fixture = new Pool({
      connectionString: process.env.DATABASE_MIGRATION_URL ?? process.env.DATABASE_URL,
      ssl,
    });
    const apiPool = new Pool({
      connectionString: process.env.RUNTIME_DATABASE_URL ?? process.env.DATABASE_URL,
      ssl,
      ...(process.env.RUNTIME_DATABASE_URL ? {} : { options: "-c role=bdc" }),
    });
    const migrationPool = new Pool({
      connectionString: process.env.DATABASE_MIGRATION_URL ?? process.env.DATABASE_URL,
      ssl,
    });
    try {
      await ensureAutomationEventOutbox(migrationPool);
      await ensureAutomationEngine(migrationPool);
      await ensureAutomationWebhookDeliveries(migrationPool);
      await ensureCrmInboundWebhookTables(migrationPool);
      await ensureTenantRowLevelSecurity(migrationPool);
      await ensureRuntimeRolePrivileges(migrationPool);
    } finally {
      await migrationPool.end();
    }

    const tenantId = randomUUID();
    const token = randomBytes(32).toString("base64url");
    const tokenHash = createHash("sha256").update(token).digest("hex");
    const tenantClient = await apiPool.connect();
    const webhookAdminSecret = "local-inbound-to-outbound-e2e-admin-secret";
    const webhookSigningSecret = "local-inbound-to-outbound-e2e-signing-secret";
    const cryptor = new Aes256GcmTokenCryptor("local-inbound-to-outbound-e2e-encryption-key");
    const receivedEvents: Array<{ type: string; origin: string }> = [];
    const tenantSigningSecrets = new Map<string, string>();
    const app = express();
    app.post("/configure", express.json(), (request, response) => {
      if (request.header("x-bdc-config-secret") !== webhookAdminSecret)
        return response.status(401).end();
      tenantSigningSecrets.set(request.body.tenantId, request.body.signingSecret);
      return response.status(204).end();
    });
    app.post("/events", express.raw({ type: "application/json" }), (request, response) => {
      const body = Buffer.isBuffer(request.body) ? request.body.toString("utf8") : "";
      const event = JSON.parse(body) as { tenantId: string; type: string; origin: string };
      const signingSecret = tenantSigningSecrets.get(event.tenantId) ?? "";
      if (request.header("x-bdc-signature") !== automationWebhookSignature(body, signingSecret))
        return response.status(401).end();
      receivedEvents.push({ type: event.type, origin: event.origin });
      return response.status(202).json({ accepted: true });
    });
    app.use("/webhooks/inbound", createCrmInboundWebhookRouter(apiPool, true));
    const server = app.listen(0, "127.0.0.1");
    let engineWorker: AutomationEngineWorker | undefined;
    let webhookWorker: AutomationWebhookDeliveryWorker | undefined;
    try {
      await once(server, "listening");
      await fixture.query(
        `INSERT INTO public.tenants (dealer_id,dealer_name,timezone,policy_version,status,sofia_enabled,qualification_flow_enabled,qualification_signal_enabled)
       VALUES ($1::uuid,'CRM inbound webhook E2E','America/Bogota','crm-inbound-e2e','active',false,false,false)`,
        [tenantId],
      );
      await tenantClient.query("BEGIN");
      await tenantClient.query("SELECT set_config('app.tenant_id',$1,true)", [tenantId]);
      await tenantClient.query(
        "INSERT INTO public.crm_inbound_webhook_settings(tenant_id,enabled,token_hash) VALUES($1::uuid,true,$2)",
        [tenantId, tokenHash],
      );
      await tenantClient.query("COMMIT");

      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const receiverUrl = `http://127.0.0.1:${address.port}/events`;
      await fixture.query(
        `INSERT INTO public.automation_webhook_settings(tenant_id,enabled,receiver_url,encrypted_signing_secret,event_types)
       VALUES($1::uuid,true,$2,$3,ARRAY['contact.created','contact.updated']::text[])`,
        [tenantId, receiverUrl, cryptor.encrypt(webhookSigningSecret)],
      );
      const url = `http://127.0.0.1:${address.port}/webhooks/inbound/${tenantId}/contacts`;
      const headers = {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "idempotency-key": "website-form:lead-42",
      };
      const payload = {
        source: "website-form",
        externalId: "lead-42",
        contact: {
          name: "CRM Inbound E2E Ana",
          phone: "+1 555 0198",
          email: "CRM-INBOUND-E2E@example.test",
          preferredLanguage: "es",
        },
      };

      const rejected = await fetch(url, {
        method: "POST",
        headers: { ...headers, authorization: "Bearer wrong-token" },
        body: JSON.stringify(payload),
      });
      assert.equal(rejected.status, 401);
      const created = await fetch(url, { method: "POST", headers, body: JSON.stringify(payload) });
      assert.equal(created.status, 201, await created.clone().text());
      const createdBody = (await created.json()) as {
        action: string;
        contactId: string;
        duplicate: boolean;
      };
      assert.deepEqual(
        { action: createdBody.action, duplicate: createdBody.duplicate },
        { action: "created", duplicate: false },
      );

      const retry = await fetch(url, { method: "POST", headers, body: JSON.stringify(payload) });
      assert.equal(retry.status, 200);
      assert.deepEqual(await retry.json(), {
        ok: true,
        action: "created",
        contactId: createdBody.contactId,
        duplicate: true,
      });
      const keyConflict = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          ...payload,
          contact: { ...payload.contact, name: "Changed under same key" },
        }),
      });
      assert.equal(keyConflict.status, 409);

      const updated = await fetch(url, {
        method: "POST",
        headers: { ...headers, "idempotency-key": "website-form:lead-42:update" },
        body: JSON.stringify({
          ...payload,
          contact: {
            ...payload.contact,
            name: "CRM Inbound E2E Ana Updated",
            phone: "+1 555 0199",
          },
        }),
      });
      assert.equal(updated.status, 200, await updated.clone().text());
      const updatedBody = (await updated.json()) as {
        action: string;
        contactId: string;
        duplicate: boolean;
      };
      assert.deepEqual(
        {
          action: updatedBody.action,
          duplicate: updatedBody.duplicate,
          contactId: updatedBody.contactId,
        },
        { action: "updated", duplicate: false, contactId: createdBody.contactId },
      );

      const contact = await fixture.query<{
        display_name: string;
        phone: string;
        provider_contact_id: string;
      }>(
        "SELECT display_name,phone,provider_contact_id FROM public.contacts WHERE tenant_id=$1::uuid AND id=$2::uuid",
        [tenantId, createdBody.contactId],
      );
      assert.deepEqual(contact.rows[0], {
        display_name: "CRM Inbound E2E Ana Updated",
        phone: "+1 555 0199",
        provider_contact_id: "manual:webhook:website-form:lead-42",
      });
      const events = await fixture.query<{ event_type: string; origin: string; source: string }>(
        `SELECT event_type,origin,payload->>'source' AS source FROM public.automation_event_outbox
       WHERE tenant_id=$1::uuid AND entity_id=$2::uuid ORDER BY created_at,id`,
        [tenantId, createdBody.contactId],
      );
      assert.deepEqual(
        events.rows.map((event) => [event.event_type, event.origin, event.source]),
        [
          ["contact.created", "generic_webhook", "webhook"],
          ["contact.updated", "generic_webhook", null],
        ],
      );

      engineWorker = new AutomationEngineWorker(apiPool, 15, undefined, false, true);
      webhookWorker = new AutomationWebhookDeliveryWorker(
        apiPool,
        receiverUrl,
        webhookAdminSecret,
        cryptor,
        15,
      );
      await webhookWorker.start();
      await engineWorker.start();
      for (let attempt = 0; attempt < 400 && receivedEvents.length < 2; attempt++)
        await new Promise((resolve) => setTimeout(resolve, 15));
      const eventStates = await fixture.query(
        "SELECT event_type,status,attempts,last_error FROM public.automation_event_outbox WHERE tenant_id=$1::uuid ORDER BY created_at,id",
        [tenantId],
      );
      const deliveryStates = await fixture.query(
        "SELECT event_type,status,attempts,response_status,last_error FROM public.automation_webhook_deliveries WHERE tenant_id=$1::uuid ORDER BY created_at,id",
        [tenantId],
      );
      assert.deepEqual(
        receivedEvents.sort((left, right) => left.type.localeCompare(right.type)),
        [
          { type: "contact.created", origin: "generic_webhook" },
          { type: "contact.updated", origin: "generic_webhook" },
        ],
        JSON.stringify({ eventStates: eventStates.rows, deliveryStates: deliveryStates.rows }),
      );
      let deliveries = await fixture.query<{ status: string; total: number }>(
        "SELECT status,count(*)::int AS total FROM public.automation_webhook_deliveries WHERE tenant_id=$1::uuid GROUP BY status",
        [tenantId],
      );
      for (
        let attempt = 0;
        attempt < 100 && deliveries.rows.some((row) => row.status !== "sent");
        attempt++
      ) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        deliveries = await fixture.query<{ status: string; total: number }>(
          "SELECT status,count(*)::int AS total FROM public.automation_webhook_deliveries WHERE tenant_id=$1::uuid GROUP BY status",
          [tenantId],
        );
      }
      assert.deepEqual(deliveries.rows, [{ status: "sent", total: 2 }]);
    } finally {
      await engineWorker?.stop();
      await webhookWorker?.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      tenantClient.release();
      await fixture
        .query("DELETE FROM public.tenants WHERE dealer_id=$1::uuid", [tenantId])
        .catch(() => undefined);
      await apiPool.end();
      await fixture.end();
    }
  },
);
