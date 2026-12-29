import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import express from "express";
import { Pool } from "pg";
import test from "node:test";
import { ensureAdminAuditTable } from "@/features/identity/infrastructure/persistence/postgres/admin-audit.migration";
import { ensureTenantRowLevelSecurity } from "@/features/identity/infrastructure/persistence/postgres/tenant-rls.migration";
import { createIdentityRouter } from "@/features/identity/presentation/http/identity.routes";
import { Aes256GcmTokenCryptor } from "@/modules/security/infrastructure/aes256-gcm-token.cryptor";
import { ensureAutomationWorkflows } from "@/modules/automations/infrastructure/persistence/postgres/automation-workflows.migration";
import { ensureAutomationEventOutbox } from "@/modules/automations/infrastructure/persistence/postgres/automation-event-outbox.migration";
import { ensureAutomationEngine } from "@/modules/automations/infrastructure/persistence/postgres/automation-engine.migration";
import { ensureAutomationWebhookDeliveries } from "@/modules/automations/infrastructure/persistence/postgres/automation-webhook-deliveries.migration";
import { AUTOMATION_EVENT_TYPES } from "@/modules/automations/domain/automation-event";
import { ensureRuntimeRolePrivileges } from "@/infrastructure/database/runtime-role.migration";
import { AutomationEngineWorker } from "@/modules/automations/application/automation-engine.worker";
import { AutomationMessageDeliveryWorker } from "@/modules/automations/application/automation-message-delivery.worker";
import {
  AutomationWebhookDeliveryWorker,
  automationWebhookSignature,
} from "@/modules/automations/application/automation-webhook-delivery.worker";
import { LocalAutomationMessageOutboxProvider } from "@/modules/automations/infrastructure/local-automation-message-outbox.provider";
import {
  RetryableOutboundMessageError,
  type OutboundMessageProviderPort,
} from "@/modules/control/application/ports/outbound-message-sender.port";
import { ensureOpportunitiesTable } from "@/features/opportunities/infrastructure/persistence/postgres/opportunities.migration";
import { ensureWebhookTables } from "@/modules/webhooks/infrastructure/persistence/postgres/webhooks.migration";
import { ensureConversationWorkflowColumns } from "@/features/contacts/infrastructure/persistence/postgres/conversation-workflow.migration";
import { ensureConversationMessageDelivery } from "@/features/contacts/infrastructure/persistence/postgres/conversation-messages.migration";
import { ensureAppointmentsTables } from "@/features/appointments/infrastructure/persistence/postgres/appointments.migration";
import { ensureTasksTable } from "@/features/tasks/infrastructure/persistence/postgres/tasks.migration";
import { ensureNotificationsTable } from "@/features/notifications/infrastructure/persistence/postgres/notifications.migration";
import { ensureMetaMessagingTables } from "@/features/meta/infrastructure/persistence/postgres/meta-messaging.migration";
import { PostgresMetaMessagingConnectionRepository } from "@/features/meta/infrastructure/persistence/postgres/postgres-meta-messaging-connection.repository";
import { MetaGraphApiClient } from "@/features/meta/infrastructure/meta-graph-api.client";
import { MetaOutboundMessageProvider } from "@/features/meta/infrastructure/meta-outbound-message.provider";

const enabled = process.env.AUTOMATION_WORKFLOWS_E2E === "1" && Boolean(process.env.DATABASE_URL);
test(
  "local automation workflow drafts persist revisions and remain dealer-scoped",
  { skip: !enabled },
  async () => {
    const ssl = ["1", "true", "yes"].includes((process.env.PGSSL ?? "").toLowerCase())
      ? { rejectUnauthorized: false }
      : undefined;
    const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl });
    const apiPool = new Pool({
      connectionString: process.env.RUNTIME_DATABASE_URL ?? process.env.DATABASE_URL,
      ssl,
      ...(process.env.RUNTIME_DATABASE_URL ? {} : { options: "-c role=bdc" }),
    });
    const migrationPool = new Pool({
      connectionString: process.env.DATABASE_MIGRATION_URL ?? process.env.DATABASE_URL,
      ssl,
    });
    await ensureAdminAuditTable(migrationPool);
    await ensureWebhookTables(migrationPool);
    await ensureConversationWorkflowColumns(migrationPool);
    await ensureOpportunitiesTable(migrationPool);
    await ensureAppointmentsTables(migrationPool);
    await ensureTasksTable(migrationPool);
    await ensureNotificationsTable(migrationPool);
    await ensureMetaMessagingTables(migrationPool);
    await ensureAutomationWorkflows(migrationPool);
    await ensureAutomationEventOutbox(migrationPool);
    await ensureAutomationEngine(migrationPool);
    await ensureAutomationWebhookDeliveries(migrationPool);
    await ensureTenantRowLevelSecurity(migrationPool);
    await ensureRuntimeRolePrivileges(migrationPool);
    await migrationPool.end();
    const fixture = await pool.connect();
    const tenantIds = [randomUUID(), randomUUID()];
    const userIds: string[] = [];
    const managerId = randomUUID();
    const otherManagerId = randomUUID();
    const roundRobinAdvisorIds: string[] = [];
    const tokens = tenantIds.map(() => randomBytes(32).toString("base64url"));
    const hashes = tokens.map((token) => createHash("sha256").update(token).digest("hex"));
    const advisorToken = randomBytes(32).toString("base64url");
    const webhookSecret = "webhook-delivery-integration-test-secret-over-32-bytes";
    const webhookCryptor = new Aes256GcmTokenCryptor(
      "automation integration encryption key above thirty two bytes",
    );
    const dealerSigningSecrets = new Map<string, string>();
    const receivedWebhookKeys = new Set<string>();
    const receivedWebhookEvents: Array<{
      eventId: string;
      eventType: string;
      idempotencyKey: string;
      tenantId: string;
    }> = [];
    let failNextWebhook = false;
    let metaSimulator: ReturnType<typeof createServer> | undefined;
    const app = express();
    app.post("/local-webhook", express.raw({ type: "application/json" }), (request, response) => {
      const body = Buffer.isBuffer(request.body) ? request.body.toString("utf8") : "";
      const event = JSON.parse(body) as { eventId: string; type: string; tenantId: string };
      const signingSecret = dealerSigningSecrets.get(event.tenantId) ?? webhookSecret;
      if (request.header("x-bdc-signature") !== automationWebhookSignature(body, signingSecret))
        return response.status(401).json({ error: "invalid_signature" });
      if (failNextWebhook) {
        failNextWebhook = false;
        return response.status(503).json({ error: "local_receiver_busy" });
      }
      const idempotencyKey = request.header("x-bdc-idempotency-key") ?? "";
      if (receivedWebhookKeys.has(idempotencyKey))
        return response.status(200).json({ accepted: true, duplicate: true });
      receivedWebhookKeys.add(idempotencyKey);
      receivedWebhookEvents.push({
        eventId: event.eventId,
        eventType: event.type,
        idempotencyKey,
        tenantId: event.tenantId,
      });
      return response.status(202).json({ accepted: true, duplicate: false });
    });
    app.use(express.json());
    app.post("/configure", (request, response) => {
      if (request.header("x-bdc-config-secret") !== webhookSecret)
        return response.status(401).json({ error: "invalid_config_signature" });
      dealerSigningSecrets.set(request.body.tenantId, request.body.signingSecret);
      return response.status(204).end();
    });
    app.use(
      "/auth",
      createIdentityRouter(apiPool, {
        production: false,
        automationAiClassificationEnabled: true,
        automationMessageDeliveryEnabled: true,
        automationLocalMessageOutboxEnabled: true,
        automationLocalWebhookDeliveryEnabled: true,
        automationWebhookCryptor: webhookCryptor,
      }),
    );
    let server: ReturnType<typeof app.listen> | undefined;
    const request = (port: number, token: string, path: string, init: RequestInit = {}) =>
      fetch(`http://127.0.0.1:${port}${path}`, {
        ...init,
        headers: {
          cookie: `bdc_os_session=${token}`,
          ...(init.body ? { "content-type": "application/json" } : {}),
          ...init.headers,
        },
      });
    try {
      const users = await Promise.all(
        tenantIds.map((_, i) =>
          fixture.query<{ id: string }>(
            "INSERT INTO public.app_users (email,display_name,account_type,status) VALUES ($1,$2,'user','active') RETURNING id::text AS id",
            [`crm05d-${randomUUID()}@example.test`, `CRM05D Dealer ${i + 1}`],
          ),
        ),
      );
      userIds.push(...users.map((result) => result.rows[0]!.id));
      for (const [i, tenantId] of tenantIds.entries()) {
        await fixture.query("BEGIN");
        await fixture.query("SET LOCAL ROLE bdc");
        await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantId]);
        await fixture.query(
          "INSERT INTO public.tenants (dealer_id,dealer_name,timezone,policy_version,status,sofia_enabled,qualification_flow_enabled,qualification_signal_enabled) VALUES ($1,$2,'America/New_York','crm05d-e2e','active',false,false,false)",
          [tenantId, `CRM05D E2E Dealer ${i + 1}`],
        );
        await fixture.query(
          "INSERT INTO public.user_tenant_memberships (user_id,tenant_id) VALUES ($1,$2)",
          [userIds[i], tenantId],
        );
        await fixture.query("COMMIT");
        await fixture.query(
          "INSERT INTO public.app_sessions (user_id,token_hash,expires_at) VALUES ($1,$2,now()+interval '15 minutes')",
          [userIds[i], hashes[i]],
        );
      }
      await fixture.query(
        "INSERT INTO public.app_users (id,email,display_name,account_type,status) VALUES ($1,$2,'CRM05D Manager','user','active')",
        [managerId, `crm05d-manager-${managerId}@example.test`],
      );
      await fixture.query(
        "INSERT INTO public.user_tenant_memberships (user_id,tenant_id,role) VALUES ($1,$2,'manager')",
        [managerId, tenantIds[0]],
      );
      await fixture.query("UPDATE public.app_sessions SET user_id=$2::uuid WHERE token_hash=$1", [
        hashes[0],
        managerId,
      ]);
      await fixture.query(
        "INSERT INTO public.app_users (id,email,display_name,account_type,status) VALUES ($1,$2,'CRM05D Other Manager','user','active')",
        [otherManagerId, `crm05d-manager-${otherManagerId}@example.test`],
      );
      await fixture.query(
        "INSERT INTO public.user_tenant_memberships (user_id,tenant_id,role) VALUES ($1,$2,'manager')",
        [otherManagerId, tenantIds[1]],
      );
      await fixture.query("UPDATE public.app_sessions SET user_id=$2::uuid WHERE token_hash=$1", [
        hashes[1],
        otherManagerId,
      ]);
      await fixture.query(
        "INSERT INTO public.app_sessions (user_id,token_hash,expires_at) VALUES ($1,$2,now()+interval '15 minutes')",
        [userIds[0], createHash("sha256").update(advisorToken).digest("hex")],
      );
      server = app.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const port = address.port;
      const localReceiverUrl = "http://127.0.0.1:" + port + "/local-webhook";
      const queueWebhookMatrixDelivery = async (tenantId: string, eventType: string) => {
        const eventId = randomUUID();
        const eventSnapshot = {
          eventId,
          tenantId,
          type: eventType,
          schemaVersion: 1,
          origin: "crm",
          entity: { id: randomUUID(), type: "contact" },
          payload: { source: "matrix-test" },
        };
        await fixture.query("BEGIN");
        try {
          await fixture.query("SET LOCAL ROLE bdc");
          await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantId]);
          await fixture.query(
            `INSERT INTO public.automation_event_outbox (id,tenant_id,event_type,origin,actor_type,actor_id,entity_type,entity_id,payload)
           VALUES ($1::uuid,$2::uuid,$3,'crm','user','webhook-matrix-e2e','contact',$4::uuid,jsonb_build_object('source','matrix-test'))`,
            [eventId, tenantId, eventType, eventSnapshot.entity.id],
          );
          await fixture.query(
            "INSERT INTO public.automation_webhook_deliveries (tenant_id,event_id,event_type,event_snapshot) VALUES ($1::uuid,$2::uuid,$3,$4::jsonb)",
            [tenantId, eventId, eventType, JSON.stringify(eventSnapshot)],
          );
          await fixture.query("COMMIT");
        } catch (error) {
          await fixture.query("ROLLBACK");
          throw error;
        }
        return eventId;
      };
      const drainWebhookQueue = async () => {
        const dispatcher = new AutomationWebhookDeliveryWorker(
          apiPool,
          localReceiverUrl,
          webhookSecret,
          webhookCryptor,
          20,
        );
        await dispatcher.start();
        try {
          for (let attempt = 0; attempt < 200; attempt++) {
            const pending = await fixture.query<{ total: number }>(
              "SELECT COUNT(*)::int AS total FROM public.automation_webhook_deliveries WHERE status IN ('pending','processing')",
            );
            if (pending.rows[0]?.total === 0) break;
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
        } finally {
          await dispatcher.stop();
        }
      };
      await fixture.query(
        "INSERT INTO public.automation_webhook_settings (tenant_id,enabled,receiver_url,encrypted_signing_secret,event_types) VALUES ($1::uuid,true,$2,$3,$4::text[])",
        [
          tenantIds[0],
          localReceiverUrl,
          webhookCryptor.encrypt(webhookSecret),
          ["contact.created"],
        ],
      );
      const create = await request(port, tokens[0]!, "/auth/automation/workflows", {
        method: "POST",
        body: JSON.stringify({ dealerId: tenantIds[0], name: "New message follow-up" }),
      });
      assert.equal(create.status, 201, await create.clone().text());
      const created = (await create.json()) as {
        workflow: {
          id: string;
          draft: { revision: number; definition: { name: string } };
          published: unknown;
        };
        validationIssues: Array<{ code: string }>;
      };
      assert.equal(created.workflow.draft.revision, 1);
      assert.equal(created.workflow.published, null);
      assert.ok(created.validationIssues.some((issue) => issue.code === "missing_trigger"));
      const folderName = `Seguimiento ${randomUUID().slice(0, 8)}`;
      const createFolder = await request(port, tokens[0]!, "/auth/automation/workflow-folders", {
        method: "POST",
        body: JSON.stringify({ dealerId: tenantIds[0], name: folderName }),
      });
      assert.equal(createFolder.status, 201, await createFolder.clone().text());
      const createdFolder = (await createFolder.json()) as {
        folder: { id: string; name: string; workflowCount: number };
      };
      assert.equal(createdFolder.folder.name, folderName);
      assert.equal(createdFolder.folder.workflowCount, 0);
      const duplicateFolder = await request(port, tokens[0]!, "/auth/automation/workflow-folders", {
        method: "POST",
        body: JSON.stringify({ dealerId: tenantIds[0], name: folderName.toLocaleLowerCase("es") }),
      });
      assert.equal(
        duplicateFolder.status,
        409,
        "folder names are unique case-insensitively per dealer",
      );
      const otherDealerFolderResponse = await request(
        port,
        tokens[1]!,
        "/auth/automation/workflow-folders",
        { method: "POST", body: JSON.stringify({ dealerId: tenantIds[1], name: folderName }) },
      );
      assert.equal(otherDealerFolderResponse.status, 201);
      const otherDealerFolder = (await otherDealerFolderResponse.json()) as {
        folder: { id: string };
      };
      const crossDealerFolderMove = await request(
        port,
        tokens[0]!,
        `/auth/automation/workflows/${created.workflow.id}/folder`,
        {
          method: "PUT",
          body: JSON.stringify({ dealerId: tenantIds[0], folderId: otherDealerFolder.folder.id }),
        },
      );
      assert.equal(
        crossDealerFolderMove.status,
        404,
        "a workflow cannot be moved into another dealer's folder",
      );
      const moveToFolder = await request(
        port,
        tokens[0]!,
        `/auth/automation/workflows/${created.workflow.id}/folder`,
        {
          method: "PUT",
          body: JSON.stringify({ dealerId: tenantIds[0], folderId: createdFolder.folder.id }),
        },
      );
      assert.equal(moveToFolder.status, 200, await moveToFolder.clone().text());
      const moved = (await moveToFolder.json()) as { workflow: { id: string; folderId: string } };
      assert.equal(moved.workflow.folderId, createdFolder.folder.id);
      const foldersAfterMove = await request(
        port,
        tokens[0]!,
        `/auth/automation/workflow-folders?dealerId=${tenantIds[0]}`,
      );
      const foldersAfterMoveBody = (await foldersAfterMove.json()) as {
        folders: Array<{ id: string; workflowCount: number }>;
      };
      assert.deepEqual(
        foldersAfterMoveBody.folders.map((folder) => [folder.id, folder.workflowCount]),
        [[createdFolder.folder.id, 1]],
      );
      const draft = { schemaVersion: 1, name: "New message follow-up", nodes: [], edges: [] };
      const saved = await request(
        port,
        tokens[0]!,
        `/auth/automation/workflows/${created.workflow.id}/draft?dealerId=${tenantIds[0]}`,
        {
          method: "PUT",
          body: JSON.stringify({
            dealerId: tenantIds[0],
            name: draft.name,
            definition: draft,
            expectedRevision: 1,
          }),
        },
      );
      assert.equal(saved.status, 200);
      const savedBody = (await saved.json()) as {
        workflow: { draft: { revision: number } };
        validationIssues: Array<{ code: string }>;
      };
      assert.equal(savedBody.workflow.draft.revision, 2);
      assert.ok(savedBody.validationIssues.some((issue) => issue.code === "missing_trigger"));
      const conflict = await request(
        port,
        tokens[0]!,
        `/auth/automation/workflows/${created.workflow.id}/draft?dealerId=${tenantIds[0]}`,
        {
          method: "PUT",
          body: JSON.stringify({
            dealerId: tenantIds[0],
            name: draft.name,
            definition: draft,
            expectedRevision: 1,
          }),
        },
      );
      assert.equal(conflict.status, 409);
      const crossTenant = await request(
        port,
        tokens[1]!,
        `/auth/automation/workflows/${created.workflow.id}?dealerId=${tenantIds[0]}`,
      );
      assert.equal(crossTenant.status, 403);
      const list = await request(
        port,
        tokens[0]!,
        `/auth/automation/workflows?dealerId=${tenantIds[0]}`,
      );
      assert.equal(list.status, 200);
      const listBody = (await list.json()) as {
        workflows: Array<{
          id: string;
          folderId: string | null;
          draftRevision: number;
          publishedRevision: number | null;
        }>;
      };
      assert.deepEqual(
        listBody.workflows.map((item) => [
          item.id,
          item.folderId,
          item.draftRevision,
          item.publishedRevision,
        ]),
        [[created.workflow.id, createdFolder.folder.id, 2, null]],
      );

      const switchCreate = await request(port, tokens[0]!, "/auth/automation/workflows", {
        method: "POST",
        body: JSON.stringify({ dealerId: tenantIds[0], name: "Switch control-node publish" }),
      });
      assert.equal(switchCreate.status, 201);
      const switchCreated = (await switchCreate.json()) as { workflow: { id: string } };
      const switchTriggerId = randomUUID();
      const switchId = randomUUID();
      const switchTagId = randomUUID();
      const manualCaseId = randomUUID();
      const importCaseId = randomUUID();
      const manualEndId = randomUUID();
      const importEndId = randomUUID();
      const defaultEndId = randomUUID();
      const switchDefinition = {
        schemaVersion: 1,
        name: "Switch control-node publish",
        nodes: [
          {
            id: switchTriggerId,
            type: "trigger.event",
            position: { x: 0, y: 0 },
            config: { eventType: "message.received" },
          },
          {
            id: switchId,
            type: "condition.switch",
            position: { x: 300, y: 0 },
            config: {
              field: "message.channel",
              cases: [
                { id: manualCaseId, value: "messenger" },
                { id: importCaseId, value: "whatsapp" },
              ],
            },
          },
          {
            id: switchTagId,
            type: "message.send",
            position: { x: 600, y: 0 },
            config: { body: "Respuesta QA local: recibimos tu mensaje." },
          },
          {
            id: manualEndId,
            type: "flow.end",
            position: { x: 900, y: 0 },
            config: { outcome: "complete" },
          },
          {
            id: importEndId,
            type: "flow.end",
            position: { x: 900, y: 180 },
            config: { outcome: "complete" },
          },
          {
            id: defaultEndId,
            type: "flow.end",
            position: { x: 900, y: 360 },
            config: { outcome: "complete" },
          },
        ],
        edges: [
          {
            id: randomUUID(),
            source: switchTriggerId,
            sourcePort: "next",
            target: switchId,
            targetPort: "in",
          },
          {
            id: randomUUID(),
            source: switchId,
            sourcePort: "case:" + manualCaseId,
            target: switchTagId,
            targetPort: "in",
          },
          {
            id: randomUUID(),
            source: switchTagId,
            sourcePort: "next",
            target: manualEndId,
            targetPort: "in",
          },
          {
            id: randomUUID(),
            source: switchId,
            sourcePort: "case:" + importCaseId,
            target: importEndId,
            targetPort: "in",
          },
          {
            id: randomUUID(),
            source: switchId,
            sourcePort: "default",
            target: defaultEndId,
            targetPort: "in",
          },
        ],
      };
      const switchDraft = await request(
        port,
        tokens[0]!,
        "/auth/automation/workflows/" +
          switchCreated.workflow.id +
          "/draft?dealerId=" +
          tenantIds[0],
        {
          method: "PUT",
          body: JSON.stringify({
            dealerId: tenantIds[0],
            name: switchDefinition.name,
            definition: switchDefinition,
            expectedRevision: 1,
          }),
        },
      );
      assert.equal(
        switchDraft.status,
        200,
        "Switch with complete case/default routes and a local message action saves",
      );
      const switchPublish = await request(
        port,
        tokens[0]!,
        "/auth/automation/workflows/" + switchCreated.workflow.id + "/publish",
        { method: "POST", body: JSON.stringify({ dealerId: tenantIds[0], expectedRevision: 2 }) },
      );
      assert.equal(
        switchPublish.status,
        200,
        "condition.switch is recognized as a control node when publishing: " +
          (await switchPublish.clone().text()),
      );
      const switchPublishedBody = (await switchPublish.json()) as {
        workflow: {
          published: { revision: number; definition: { nodes: Array<{ type: string }> } };
        };
      };
      assert.equal(switchPublishedBody.workflow.published.revision, 2);
      assert.ok(
        switchPublishedBody.workflow.published.definition.nodes.some(
          (node) => node.type === "condition.switch",
        ),
      );
      const localTestRunKey = randomUUID();
      const localTestResponse = await request(
        port,
        tokens[0]!,
        `/auth/automation/workflows/${switchCreated.workflow.id}/test-runs`,
        {
          method: "POST",
          body: JSON.stringify({
            dealerId: tenantIds[0],
            eventType: "message.received",
            requestKey: localTestRunKey,
          }),
        },
      );
      assert.equal(localTestResponse.status, 202, await localTestResponse.clone().text());
      const localTestBody = (await localTestResponse.json()) as {
        run: { id: string; status: string; generation: number };
        fixture: { contactName: string };
      };
      assert.equal(localTestBody.run.status, "queued");
      assert.equal(localTestBody.fixture.contactName, "QA Automatizaciones local");
      const localTestWrongTrigger = await request(
        port,
        tokens[0]!,
        `/auth/automation/workflows/${switchCreated.workflow.id}/test-runs`,
        {
          method: "POST",
          body: JSON.stringify({
            dealerId: tenantIds[0],
            eventType: "contact.created",
            requestKey: randomUUID(),
          }),
        },
      );
      assert.equal(
        localTestWrongTrigger.status,
        409,
        "local tests must use the workflow's configured trigger",
      );
      const crossDealerLocalTest = await request(
        port,
        tokens[1]!,
        `/auth/automation/workflows/${switchCreated.workflow.id}/test-runs`,
        {
          method: "POST",
          body: JSON.stringify({
            dealerId: tenantIds[0],
            eventType: "message.received",
            requestKey: randomUUID(),
          }),
        },
      );
      assert.equal(crossDealerLocalTest.status, 403, "local tests remain dealer-scoped");

      const triggerId = randomUUID();
      const actionId = randomUUID();
      const endId = randomUUID();
      const opportunityId = randomUUID();
      const executableDefinition = {
        schemaVersion: 1,
        name: "Oportunidad nueva a en proceso",
        nodes: [
          {
            id: triggerId,
            type: "trigger.event",
            position: { x: 0, y: 0 },
            config: { eventType: "opportunity.created" },
          },
          {
            id: actionId,
            type: "opportunity.update_stage",
            position: { x: 300, y: 0 },
            config: { stage: "working" },
          },
          {
            id: endId,
            type: "flow.end",
            position: { x: 600, y: 0 },
            config: { outcome: "complete" },
          },
        ],
        edges: [
          {
            id: randomUUID(),
            source: triggerId,
            sourcePort: "next",
            target: actionId,
            targetPort: "in",
          },
          {
            id: randomUUID(),
            source: actionId,
            sourcePort: "next",
            target: endId,
            targetPort: "in",
          },
        ],
      };
      const savedExecutable = await request(
        port,
        tokens[0]!,
        `/auth/automation/workflows/${created.workflow.id}/draft?dealerId=${tenantIds[0]}`,
        {
          method: "PUT",
          body: JSON.stringify({
            dealerId: tenantIds[0],
            name: executableDefinition.name,
            definition: executableDefinition,
            expectedRevision: 2,
          }),
        },
      );
      assert.equal(savedExecutable.status, 200);
      const publish = await request(
        port,
        tokens[0]!,
        `/auth/automation/workflows/${created.workflow.id}/publish`,
        { method: "POST", body: JSON.stringify({ dealerId: tenantIds[0], expectedRevision: 3 }) },
      );
      assert.equal(publish.status, 200);
      const publishBody = (await publish.json()) as {
        workflow: {
          draft: { revision: number };
          published: { revision: number; definition: { name: string } };
        };
      };
      assert.equal(publishBody.workflow.published.revision, 3);
      assert.equal(publishBody.workflow.published.definition.name, executableDefinition.name);
      const crossTenantPublish = await request(
        port,
        tokens[1]!,
        `/auth/automation/workflows/${created.workflow.id}/publish`,
        { method: "POST", body: JSON.stringify({ dealerId: tenantIds[0], expectedRevision: 3 }) },
      );
      assert.equal(crossTenantPublish.status, 403);

      await fixture.query("BEGIN");
      await fixture.query("SET LOCAL ROLE bdc");
      await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantIds[0]]);
      await fixture.query(
        "INSERT INTO public.opportunities (id,tenant_id,title,contact_name,amount_cents,stage) VALUES ($1::uuid,$2::uuid,'CRM-05 local workflow','Lead sintético',125000,'new')",
        [opportunityId, tenantIds[0]],
      );
      const webhookEventId = randomUUID();
      await fixture.query(
        "INSERT INTO public.automation_event_outbox (id,tenant_id,event_type,origin,actor_type,entity_type,entity_id,payload) VALUES ($1::uuid,$2::uuid,'contact.created','system','system','contact',$3::uuid,'{\"source\":\"manual\"}'::jsonb)",
        [webhookEventId, tenantIds[0], randomUUID()],
      );
      await fixture.query("COMMIT");
      const worker = new AutomationEngineWorker(apiPool, 20, undefined, true, true);
      await worker.start();
      let execution: { status: string; step_status: string | null } | undefined;
      let localTestStatus: string | undefined;
      let webhookQueued = false;
      try {
        for (let attempt = 0; attempt < 200; attempt++) {
          execution = (
            await fixture.query<{ status: string; step_status: string | null }>(
              `SELECT r.status,s.status AS step_status FROM public.automation_runs r
             JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id
             LEFT JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id AND s.node_id=$3::uuid
            WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.entity_id=$4::uuid ORDER BY r.generation DESC LIMIT 1`,
              [tenantIds[0], created.workflow.id, actionId, opportunityId],
            )
          ).rows[0];
          localTestStatus = (
            await fixture.query<{ status: string }>(
              "SELECT status FROM public.automation_runs WHERE tenant_id=$1::uuid AND id=$2::uuid",
              [tenantIds[0], localTestBody.run.id],
            )
          ).rows[0]?.status;
          webhookQueued = Boolean(
            (
              await fixture.query(
                "SELECT 1 FROM public.automation_webhook_deliveries WHERE tenant_id=$1::uuid AND event_id=$2::uuid",
                [tenantIds[0], webhookEventId],
              )
            ).rowCount,
          );
          if (execution?.status === "succeeded" && localTestStatus === "succeeded" && webhookQueued)
            break;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      } finally {
        await worker.stop();
      }
      assert.deepEqual(execution, { status: "succeeded", step_status: "succeeded" });
      const localTestRunResult = await fixture.query<{
        status: string;
        event_id: string;
        workflow_id: string;
        last_error: string | null;
        attempts: number;
      }>(
        "SELECT status,event_id::text AS event_id,workflow_id::text AS workflow_id,last_error,attempts FROM public.automation_runs WHERE tenant_id=$1::uuid AND id=$2::uuid",
        [tenantIds[0], localTestBody.run.id],
      );
      assert.equal(
        localTestRunResult.rows[0]?.status,
        "succeeded",
        JSON.stringify(localTestRunResult.rows[0]),
      );
      assert.equal(localTestRunResult.rows[0]?.workflow_id, switchCreated.workflow.id);
      const localTestEventRuns = await fixture.query<{ count: number }>(
        "SELECT COUNT(*)::int AS count FROM public.automation_runs WHERE tenant_id=$1::uuid AND event_id=$2::uuid",
        [tenantIds[0], localTestRunResult.rows[0]?.event_id],
      );
      assert.equal(
        localTestEventRuns.rows[0]?.count,
        1,
        "a local test event runs only its selected workflow",
      );
      const localTestDelivery = await fixture.query<{
        id: string;
        status: string;
        body: string;
        source_message_id: string | null;
      }>(
        `SELECT id::text AS id,status,body,source_message_id::text AS source_message_id
         FROM public.automation_message_deliveries
        WHERE tenant_id=$1::uuid AND run_id=$2::uuid AND node_id=$3::uuid`,
        [tenantIds[0], localTestBody.run.id, switchTagId],
      );
      assert.equal(
        localTestDelivery.rows.length,
        1,
        "the real engine creates one local delivery for the message action",
      );
      assert.equal(localTestDelivery.rows[0]?.status, "pending");
      assert.equal(localTestDelivery.rows[0]?.body, "Respuesta QA local: recibimos tu mensaje.");
      assert.equal(
        localTestDelivery.rows[0]?.source_message_id,
        (
          await fixture.query<{ entity_id: string }>(
            "SELECT entity_id::text AS entity_id FROM public.automation_event_outbox WHERE tenant_id=$1::uuid AND id=$2::uuid",
            [tenantIds[0], localTestRunResult.rows[0]?.event_id],
          )
        ).rows[0]?.entity_id,
        "the delivery references its synthetic inbound trigger message",
      );
      const localTestDispatcher = new AutomationMessageDeliveryWorker(
        apiPool,
        new LocalAutomationMessageOutboxProvider(),
        20,
      );
      await localTestDispatcher.start();
      try {
        for (let attempt = 0; attempt < 150; attempt++) {
          const current = await fixture.query<{ status: string; provider_status: string | null }>(
            "SELECT status,provider_status FROM public.automation_message_deliveries WHERE tenant_id=$1::uuid AND id=$2::uuid",
            [tenantIds[0], localTestDelivery.rows[0]!.id],
          );
          if (current.rows[0]?.status === "sent") break;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      } finally {
        await localTestDispatcher.stop();
      }
      const localTestDeliveryResult = await fixture.query<{
        status: string;
        provider_status: string | null;
        provider_message_id: string | null;
      }>(
        "SELECT status,provider_status,provider_message_id FROM public.automation_message_deliveries WHERE tenant_id=$1::uuid AND id=$2::uuid",
        [tenantIds[0], localTestDelivery.rows[0]!.id],
      );
      assert.equal(localTestDeliveryResult.rows[0]?.status, "sent");
      assert.equal(localTestDeliveryResult.rows[0]?.provider_status, "local_recorded");
      assert.match(
        localTestDeliveryResult.rows[0]?.provider_message_id ?? "",
        /^local-outbox:[0-9a-f-]{36}$/i,
        "only the local outbox provider returns this receipt",
      );
      const localTestHistoryResponse = await request(
        port,
        tokens[0]!,
        `/auth/automation/workflows/${switchCreated.workflow.id}/runs?dealerId=${tenantIds[0]}`,
      );
      assert.equal(localTestHistoryResponse.status, 200);
      const localTestHistory = (await localTestHistoryResponse.json()) as {
        runs: Array<{
          id: string;
          steps: Array<{
            nodeId: string;
            status: string;
            delivery?: {
              id: string;
              status: string;
              channel: string;
              attempts: number;
              providerStatus: string | null;
              providerStatusAt: string | null;
              lastError: string | null;
              updatedAt: string;
              canResolveLocally: boolean;
            } | null;
          }>;
        }>;
      };
      const localTestMessageStep = localTestHistory.runs
        .find((run) => run.id === localTestBody.run.id)
        ?.steps.find((step) => step.nodeId === switchTagId);
      assert.equal(localTestMessageStep?.status, "succeeded");
      assert.deepEqual(
        {
          id: localTestMessageStep?.delivery?.id,
          status: localTestMessageStep?.delivery?.status,
          channel: localTestMessageStep?.delivery?.channel,
          attempts: localTestMessageStep?.delivery?.attempts,
          providerStatus: localTestMessageStep?.delivery?.providerStatus,
          lastError: localTestMessageStep?.delivery?.lastError,
          canResolveLocally: localTestMessageStep?.delivery?.canResolveLocally,
        },
        {
          id: localTestDelivery.rows[0]!.id,
          status: "sent",
          channel: "messenger",
          attempts: 1,
          providerStatus: "local_recorded",
          lastError: null,
          canResolveLocally: true,
        },
        "the local test execution history shows its outbox receipt and state",
      );
      assert.ok(localTestMessageStep?.delivery?.providerStatusAt);
      assert.equal(typeof localTestMessageStep?.delivery?.updatedAt, "string");
      assert.equal(
        webhookQueued,
        true,
        "event dispatch atomically schedules a durable webhook delivery",
      );
      const webhookDelivery = await fixture.query<{ id: string; status: string; attempts: number }>(
        "SELECT id::text AS id,status,attempts FROM public.automation_webhook_deliveries WHERE tenant_id=$1::uuid AND event_id=$2::uuid",
        [tenantIds[0], webhookEventId],
      );
      assert.deepEqual(webhookDelivery.rows[0], {
        id: webhookDelivery.rows[0]?.id,
        status: "pending",
        attempts: 0,
      });
      const webhookDispatcher = new AutomationWebhookDeliveryWorker(
        apiPool,
        `http://127.0.0.1:${port}/local-webhook`,
        webhookSecret,
        webhookCryptor,
        20,
      );
      await webhookDispatcher.start();
      try {
        for (let attempt = 0; attempt < 150; attempt++) {
          const current = await fixture.query<{ status: string }>(
            "SELECT status FROM public.automation_webhook_deliveries WHERE tenant_id=$1::uuid AND id=$2::uuid",
            [tenantIds[0], webhookDelivery.rows[0]!.id],
          );
          if (current.rows[0]?.status === "sent") break;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      } finally {
        await webhookDispatcher.stop();
      }
      const webhookSent = await fixture.query<{
        status: string;
        attempts: number;
        response_status: number | null;
        last_error: string | null;
      }>(
        "SELECT status,attempts,response_status,last_error FROM public.automation_webhook_deliveries WHERE tenant_id=$1::uuid AND id=$2::uuid",
        [tenantIds[0], webhookDelivery.rows[0]!.id],
      );
      assert.deepEqual(webhookSent.rows[0], {
        status: "sent",
        attempts: 1,
        response_status: 202,
        last_error: null,
      });
      const webhookReceipt = receivedWebhookEvents.find((item) => item.eventId === webhookEventId);
      assert.deepEqual(webhookReceipt, {
        eventId: webhookEventId,
        eventType: "contact.created",
        idempotencyKey: `${tenantIds[0]}:${webhookEventId}`,
        tenantId: tenantIds[0],
      });
      failNextWebhook = true;
      await fixture.query(
        "UPDATE public.automation_webhook_deliveries SET status='pending',attempts=1,available_at=now(),delivered_at=NULL WHERE tenant_id=$1::uuid AND id=$2::uuid",
        [tenantIds[0], webhookDelivery.rows[0]!.id],
      );
      const transientWebhookDispatcher = new AutomationWebhookDeliveryWorker(
        apiPool,
        `http://127.0.0.1:${port}/local-webhook`,
        webhookSecret,
        webhookCryptor,
        20,
      );
      await transientWebhookDispatcher.start();
      try {
        for (let attempt = 0; attempt < 100; attempt++) {
          const current = await fixture.query<{ status: string; attempts: number }>(
            "SELECT status,attempts FROM public.automation_webhook_deliveries WHERE tenant_id=$1::uuid AND id=$2::uuid",
            [tenantIds[0], webhookDelivery.rows[0]!.id],
          );
          if (current.rows[0]?.status === "pending" && current.rows[0]?.attempts === 2) break;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      } finally {
        await transientWebhookDispatcher.stop();
      }
      const transientWebhook = await fixture.query<{
        status: string;
        attempts: number;
        response_status: number | null;
        last_error: string | null;
      }>(
        "SELECT status,attempts,response_status,last_error FROM public.automation_webhook_deliveries WHERE tenant_id=$1::uuid AND id=$2::uuid",
        [tenantIds[0], webhookDelivery.rows[0]!.id],
      );
      assert.deepEqual(transientWebhook.rows[0], {
        status: "pending",
        attempts: 2,
        response_status: 503,
        last_error: "El receptor respondió HTTP 503.",
      });
      await fixture.query(
        "UPDATE public.automation_webhook_deliveries SET available_at=now() WHERE tenant_id=$1::uuid AND id=$2::uuid",
        [tenantIds[0], webhookDelivery.rows[0]!.id],
      );
      const retryWebhookDispatcher = new AutomationWebhookDeliveryWorker(
        apiPool,
        `http://127.0.0.1:${port}/local-webhook`,
        webhookSecret,
        webhookCryptor,
        20,
      );
      await retryWebhookDispatcher.start();
      try {
        for (let attempt = 0; attempt < 100; attempt++) {
          const current = await fixture.query<{ status: string; attempts: number }>(
            "SELECT status,attempts FROM public.automation_webhook_deliveries WHERE tenant_id=$1::uuid AND id=$2::uuid",
            [tenantIds[0], webhookDelivery.rows[0]!.id],
          );
          if (current.rows[0]?.status === "sent" && current.rows[0]?.attempts === 3) break;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      } finally {
        await retryWebhookDispatcher.stop();
      }
      const retryWebhook = await fixture.query<{
        status: string;
        attempts: number;
        response_status: number | null;
      }>(
        "SELECT status,attempts,response_status FROM public.automation_webhook_deliveries WHERE tenant_id=$1::uuid AND id=$2::uuid",
        [tenantIds[0], webhookDelivery.rows[0]!.id],
      );
      assert.deepEqual(retryWebhook.rows[0], { status: "sent", attempts: 3, response_status: 200 });
      assert.equal(
        receivedWebhookEvents.filter((item) => item.eventId === webhookEventId).length,
        1,
        "an at-least-once retry is deduplicated by the local receiver",
      );

      const portProbe = createServer();
      portProbe.listen(0, "127.0.0.1");
      await once(portProbe, "listening");
      const probeAddress = portProbe.address();
      assert.ok(probeAddress && typeof probeAddress !== "string");
      const outagePort = probeAddress.port;
      await new Promise<void>((resolve, reject) =>
        portProbe.close((error) => (error ? reject(error) : resolve())),
      );
      const outageUrl = `http://127.0.0.1:${outagePort}/local-webhook`;
      await fixture.query(
        "UPDATE public.automation_webhook_settings SET receiver_url=$2 WHERE tenant_id=$1::uuid",
        [tenantIds[0], outageUrl],
      );
      try {
        const outageEventId = await queueWebhookMatrixDelivery(tenantIds[0]!, "contact.created");
        const outageDispatcher = new AutomationWebhookDeliveryWorker(
          apiPool,
          outageUrl,
          webhookSecret,
          webhookCryptor,
          20,
        );
        await outageDispatcher.start();
        try {
          for (let attempt = 0; attempt < 100; attempt++) {
            const current = await fixture.query<{ status: string; attempts: number }>(
              "SELECT status,attempts FROM public.automation_webhook_deliveries WHERE tenant_id=$1::uuid AND event_id=$2::uuid",
              [tenantIds[0], outageEventId],
            );
            if (current.rows[0]?.status === "pending" && current.rows[0]?.attempts === 1) break;
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
        } finally {
          await outageDispatcher.stop();
        }
        const unavailable = await fixture.query<{
          status: string;
          attempts: number;
          response_status: number | null;
          last_error: string | null;
        }>(
          "SELECT status,attempts,response_status,last_error FROM public.automation_webhook_deliveries WHERE tenant_id=$1::uuid AND event_id=$2::uuid",
          [tenantIds[0], outageEventId],
        );
        assert.equal(unavailable.rows[0]?.status, "pending");
        assert.equal(unavailable.rows[0]?.attempts, 1);
        assert.equal(unavailable.rows[0]?.response_status, null);
        assert.ok(
          unavailable.rows[0]?.last_error,
          "a connection failure is recorded without losing the delivery",
        );

        const restoredReceiver = app.listen(outagePort, "127.0.0.1");
        try {
          await once(restoredReceiver, "listening");
          await fixture.query(
            "UPDATE public.automation_webhook_deliveries SET available_at=now() WHERE tenant_id=$1::uuid AND event_id=$2::uuid",
            [tenantIds[0], outageEventId],
          );
          const recoveryDispatcher = new AutomationWebhookDeliveryWorker(
            apiPool,
            outageUrl,
            webhookSecret,
            webhookCryptor,
            20,
          );
          await recoveryDispatcher.start();
          try {
            for (let attempt = 0; attempt < 100; attempt++) {
              const current = await fixture.query<{ status: string; attempts: number }>(
                "SELECT status,attempts FROM public.automation_webhook_deliveries WHERE tenant_id=$1::uuid AND event_id=$2::uuid",
                [tenantIds[0], outageEventId],
              );
              if (current.rows[0]?.status === "sent" && current.rows[0]?.attempts === 2) break;
              await new Promise((resolve) => setTimeout(resolve, 20));
            }
          } finally {
            await recoveryDispatcher.stop();
          }
        } finally {
          await new Promise<void>((resolve, reject) =>
            restoredReceiver.close((error) => (error ? reject(error) : resolve())),
          );
        }
        const recovered = await fixture.query<{
          status: string;
          attempts: number;
          response_status: number | null;
        }>(
          "SELECT status,attempts,response_status FROM public.automation_webhook_deliveries WHERE tenant_id=$1::uuid AND event_id=$2::uuid",
          [tenantIds[0], outageEventId],
        );
        assert.deepEqual(recovered.rows[0], { status: "sent", attempts: 2, response_status: 202 });
        assert.equal(
          receivedWebhookEvents.filter((item) => item.eventId === outageEventId).length,
          1,
          "recovery sends the durable event once",
        );
      } finally {
        await fixture.query(
          "UPDATE public.automation_webhook_settings SET receiver_url=$2 WHERE tenant_id=$1::uuid",
          [tenantIds[0], localReceiverUrl],
        );
      }

      await fixture.query(
        "UPDATE public.automation_webhook_settings SET enabled=false WHERE tenant_id=$1::uuid",
        [tenantIds[0]],
      );
      const disabledEventId = await queueWebhookMatrixDelivery(tenantIds[0]!, "contact.created");
      await drainWebhookQueue();
      const disabledDelivery = await fixture.query<{ status: string; attempts: number }>(
        "SELECT status,attempts FROM public.automation_webhook_deliveries WHERE tenant_id=$1::uuid AND event_id=$2::uuid",
        [tenantIds[0], disabledEventId],
      );
      assert.deepEqual(
        disabledDelivery.rows[0],
        { status: "suppressed", attempts: 1 },
        "disabled dealer deliveries are recorded as suppressed without sending",
      );
      assert.equal(
        receivedWebhookEvents.some((item) => item.eventId === disabledEventId),
        false,
      );
      await fixture.query(
        "UPDATE public.automation_webhook_settings SET enabled=true WHERE tenant_id=$1::uuid",
        [tenantIds[0]],
      );

      const filteredEventId = await queueWebhookMatrixDelivery(tenantIds[0]!, "contact.updated");
      await drainWebhookQueue();
      const filteredDelivery = await fixture.query<{ status: string; attempts: number }>(
        "SELECT status,attempts FROM public.automation_webhook_deliveries WHERE tenant_id=$1::uuid AND event_id=$2::uuid",
        [tenantIds[0], filteredEventId],
      );
      assert.deepEqual(
        filteredDelivery.rows[0],
        { status: "suppressed", attempts: 1 },
        "an event excluded from the dealer selection is recorded as suppressed",
      );
      assert.equal(
        receivedWebhookEvents.some((item) => item.eventId === filteredEventId),
        false,
      );

      const secondDealerSecret = "different-signing-secret-for-dealer-two-with-32-bytes";
      await fixture.query("BEGIN");
      await fixture.query("SET LOCAL ROLE bdc");
      await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantIds[1]]);
      await fixture.query(
        "INSERT INTO public.automation_webhook_settings (tenant_id,enabled,receiver_url,encrypted_signing_secret,event_types) VALUES ($1::uuid,true,$2,$3,$4::text[])",
        [
          tenantIds[1],
          localReceiverUrl,
          webhookCryptor.encrypt(secondDealerSecret),
          ["contact.created"],
        ],
      );
      await fixture.query("COMMIT");
      const secondDealerEventId = await queueWebhookMatrixDelivery(
        tenantIds[1]!,
        "contact.created",
      );
      await drainWebhookQueue();
      const secondDealerDelivery = await fixture.query<{
        status: string;
        attempts: number;
        response_status: number | null;
      }>(
        "SELECT status,attempts,response_status FROM public.automation_webhook_deliveries WHERE tenant_id=$1::uuid AND event_id=$2::uuid",
        [tenantIds[1], secondDealerEventId],
      );
      assert.deepEqual(secondDealerDelivery.rows[0], {
        status: "sent",
        attempts: 1,
        response_status: 202,
      });
      assert.deepEqual(
        receivedWebhookEvents.find((item) => item.eventId === secondDealerEventId),
        {
          eventId: secondDealerEventId,
          eventType: "contact.created",
          idempotencyKey: `${tenantIds[1]}:${secondDealerEventId}`,
          tenantId: tenantIds[1],
        },
        "the second dealer uses its own signing config and idempotency namespace",
      );
      const tamperedBody = JSON.stringify({
        eventId: randomUUID(),
        tenantId: tenantIds[1],
        type: "contact.created",
      });
      const invalidSignatureResponse = await request(port, tokens[1]!, "/local-webhook", {
        method: "POST",
        headers: {
          "x-bdc-event-id": JSON.parse(tamperedBody).eventId,
          "x-bdc-event-type": "contact.created",
          "x-bdc-delivery-id": randomUUID(),
          "x-bdc-idempotency-key": `${tenantIds[1]}:${JSON.parse(tamperedBody).eventId}`,
          "x-bdc-signature": automationWebhookSignature(tamperedBody, webhookSecret),
        },
        body: tamperedBody,
      });
      assert.equal(
        invalidSignatureResponse.status,
        401,
        "a signature from another dealer is rejected",
      );

      const settingsRead = await request(
        port,
        tokens[0]!,
        "/auth/automation/webhook-settings?dealerId=" + tenantIds[0],
      );
      assert.equal(settingsRead.status, 200);
      const settingsReadBody = (await settingsRead.json()) as {
        settings: {
          enabled: boolean;
          eventTypes: string[];
          secretConfigured: boolean;
          receiverUrl: string;
        };
        availableEventTypes: string[];
      };
      assert.equal(settingsReadBody.settings.enabled, true);
      assert.equal(settingsReadBody.settings.secretConfigured, true);
      assert.deepEqual(settingsReadBody.settings.eventTypes, ["contact.created"]);
      assert.ok(settingsReadBody.availableEventTypes.includes("message.received"));
      assert.ok(
        !JSON.stringify(settingsReadBody).includes(webhookSecret),
        "the signing secret is never returned to the client",
      );
      const unsafeSettings = await request(port, tokens[0]!, "/auth/automation/webhook-settings", {
        method: "PUT",
        body: JSON.stringify({
          dealerId: tenantIds[0],
          enabled: true,
          receiverUrl: "https://example.com/hook",
          eventTypes: ["contact.created"],
          signingSecret: "",
        }),
      });
      assert.equal(unsafeSettings.status, 400, "external webhook destinations are rejected");

      const webhookHistoryResponse = await request(
        port,
        tokens[0]!,
        `/auth/automation/webhook-deliveries?dealerId=${tenantIds[0]}&limit=50`,
      );
      assert.equal(webhookHistoryResponse.status, 200);
      const webhookHistory = (await webhookHistoryResponse.json()) as {
        deliveries: Array<{
          id: string;
          eventId: string;
          eventType: string;
          status: string;
          attempts: number;
          responseStatus: number | null;
          lastError: string | null;
        }>;
      };
      const visibleWebhook = webhookHistory.deliveries.find(
        (delivery) => delivery.eventId === webhookEventId,
      );
      assert.deepEqual(
        {
          id: visibleWebhook?.id,
          eventId: visibleWebhook?.eventId,
          eventType: visibleWebhook?.eventType,
          status: visibleWebhook?.status,
          attempts: visibleWebhook?.attempts,
          responseStatus: visibleWebhook?.responseStatus,
          lastError: visibleWebhook?.lastError,
        },
        {
          id: webhookDelivery.rows[0]!.id,
          eventId: webhookEventId,
          eventType: "contact.created",
          status: "sent",
          attempts: 3,
          responseStatus: 200,
          lastError: null,
        },
      );
      const crossTenantWebhookHistory = await request(
        port,
        tokens[1]!,
        `/auth/automation/webhook-deliveries?dealerId=${tenantIds[0]}`,
      );
      assert.equal(
        crossTenantWebhookHistory.status,
        403,
        "webhook history remains isolated by dealer membership",
      );
      const isolatedActionId = randomUUID();
      const isolatedEndId = randomUUID();
      const isolatedDefinition = {
        schemaVersion: 1,
        name: switchDefinition.name,
        nodes: [
          {
            id: switchTriggerId,
            type: "trigger.event",
            position: { x: 0, y: 0 },
            config: { eventType: "opportunity.archived" },
          },
          {
            id: isolatedActionId,
            type: "opportunity.assign",
            position: { x: 300, y: 0 },
            config: { assignedUserId: null },
          },
          {
            id: isolatedEndId,
            type: "flow.end",
            position: { x: 600, y: 0 },
            config: { outcome: "complete" },
          },
        ],
        edges: [
          {
            id: randomUUID(),
            source: switchTriggerId,
            sourcePort: "next",
            target: isolatedActionId,
            targetPort: "in",
          },
          {
            id: randomUUID(),
            source: isolatedActionId,
            sourcePort: "next",
            target: isolatedEndId,
            targetPort: "in",
          },
        ],
      };
      const isolateSwitchDraft = await request(
        port,
        tokens[0]!,
        `/auth/automation/workflows/${switchCreated.workflow.id}/draft?dealerId=${tenantIds[0]}`,
        {
          method: "PUT",
          body: JSON.stringify({
            dealerId: tenantIds[0],
            name: isolatedDefinition.name,
            definition: isolatedDefinition,
            expectedRevision: 2,
          }),
        },
      );
      assert.equal(
        isolateSwitchDraft.status,
        200,
        "the message test workflow is retired before later message event tests",
      );
      const isolateSwitchPublish = await request(
        port,
        tokens[0]!,
        `/auth/automation/workflows/${switchCreated.workflow.id}/publish`,
        { method: "POST", body: JSON.stringify({ dealerId: tenantIds[0], expectedRevision: 3 }) },
      );
      assert.equal(
        isolateSwitchPublish.status,
        200,
        "the tested published revision is replaced with an inert trigger",
      );
      const opportunity = await fixture.query<{ stage: string }>(
        "SELECT stage FROM public.opportunities WHERE tenant_id=$1::uuid AND id=$2::uuid",
        [tenantIds[0], opportunityId],
      );
      assert.equal(opportunity.rows[0]?.stage, "working");

      const retryOpportunityId = randomUUID();
      await fixture.query("BEGIN");
      await fixture.query("SET LOCAL ROLE bdc");
      await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantIds[0]]);
      await fixture.query(
        "INSERT INTO public.opportunities (id,tenant_id,title,contact_name,amount_cents,stage) VALUES ($1::uuid,$2::uuid,'CRM-05 transient retry','Lead retry',125000,'new')",
        [retryOpportunityId, tenantIds[0]],
      );
      await fixture.query("COMMIT");

      await fixture.query("CREATE SEQUENCE IF NOT EXISTS public.crm05f_retry_fault_seq");
      await fixture.query("GRANT USAGE, SELECT ON SEQUENCE public.crm05f_retry_fault_seq TO bdc");
      await fixture.query(
        "CREATE OR REPLACE FUNCTION public.crm05f_retry_fault() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.id::text=TG_ARGV[0] AND current_setting('app.automation_origin',true)='system' AND nextval('public.crm05f_retry_fault_seq')=1 THEN RAISE EXCEPTION 'CRM-05-F transient test failure'; END IF; RETURN NEW; END $$",
      );
      await fixture.query("DROP TRIGGER IF EXISTS crm05f_retry_fault ON public.opportunities");
      await fixture.query(
        "CREATE TRIGGER crm05f_retry_fault BEFORE UPDATE ON public.opportunities FOR EACH ROW EXECUTE FUNCTION public.crm05f_retry_fault('" +
          retryOpportunityId +
          "')",
      );
      await fixture.query("SELECT setval('public.crm05f_retry_fault_seq',1,false)");
      try {
        const transientWorker = new AutomationEngineWorker(apiPool, 20);
        await transientWorker.start();
        let transientRun:
          | { id: string; status: string; step_status: string | null; step_attempts: number }
          | undefined;
        try {
          for (let attempt = 0; attempt < 100; attempt++) {
            transientRun = (
              await fixture.query<{
                id: string;
                status: string;
                step_status: string | null;
                step_attempts: number;
              }>(
                "SELECT r.id::text AS id,r.status,s.status AS step_status,s.attempts AS step_attempts FROM public.automation_runs r JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id LEFT JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id AND s.node_id=$3::uuid WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.entity_id=$4::uuid AND s.node_id=$3::uuid ORDER BY r.created_at DESC LIMIT 1",
                [tenantIds[0], created.workflow.id, actionId, retryOpportunityId],
              )
            ).rows[0];
            if (transientRun?.step_status === "failed") break;
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
        } finally {
          await transientWorker.stop();
        }
        assert.equal(
          transientRun?.step_status,
          "failed",
          "the first stage update fails transiently",
        );
        assert.equal(
          (
            await fixture.query<{ stage: string }>(
              "SELECT stage FROM public.opportunities WHERE tenant_id=$1::uuid AND id=$2::uuid",
              [tenantIds[0], retryOpportunityId],
            )
          ).rows[0]?.stage,
          "new",
        );
        await fixture.query(
          "UPDATE public.automation_runs SET status='failed',attempts=4,finished_at=now(),updated_at=now() WHERE tenant_id=$1::uuid AND id=$2::uuid",
          [tenantIds[0], transientRun!.id],
        );
        const transientRetry = await request(
          port,
          tokens[0]!,
          `/auth/automation/runs/${transientRun!.id}/retry`,
          { method: "POST", body: JSON.stringify({ dealerId: tenantIds[0] }) },
        );
        assert.equal(transientRetry.status, 200);
        const recoveryWorker = new AutomationEngineWorker(apiPool, 20);
        await recoveryWorker.start();
        try {
          for (let attempt = 0; attempt < 100; attempt++) {
            transientRun = (
              await fixture.query<{
                id: string;
                status: string;
                step_status: string | null;
                step_attempts: number;
              }>(
                "SELECT r.id::text AS id,r.status,s.status AS step_status,s.attempts AS step_attempts FROM public.automation_runs r JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id LEFT JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id AND s.node_id=$3::uuid WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.entity_id=$4::uuid AND s.node_id=$3::uuid ORDER BY r.created_at DESC LIMIT 1",
                [tenantIds[0], created.workflow.id, actionId, retryOpportunityId],
              )
            ).rows[0];
            if (transientRun?.status === "succeeded" && transientRun.step_attempts >= 2) break;
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
        } finally {
          await recoveryWorker.stop();
        }
        const transientDiagnostic = (
          await fixture.query(
            "SELECT r.status,r.current_node_id::text,r.last_error,s.status AS step_status,s.attempts AS step_attempts,s.error_message FROM public.automation_runs r LEFT JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id AND s.node_id=$3::uuid WHERE r.tenant_id=$1::uuid AND r.id=$2::uuid",
            [tenantIds[0], transientRun!.id, actionId],
          )
        ).rows[0];
        assert.equal(
          transientRun?.status,
          "succeeded",
          JSON.stringify({ transientRun, transientDiagnostic }),
        );
        assert.equal(transientRun?.step_status, "succeeded");
        assert.ok((transientRun?.step_attempts ?? 0) >= 2);
        assert.equal(
          (
            await fixture.query<{ stage: string }>(
              "SELECT stage FROM public.opportunities WHERE tenant_id=$1::uuid AND id=$2::uuid",
              [tenantIds[0], retryOpportunityId],
            )
          ).rows[0]?.stage,
          "working",
        );
        const recoveredStageAudit = await fixture.query<{ total: number }>(
          "SELECT COUNT(*)::int AS total FROM public.admin_audit_events WHERE target_tenant_id=$1::uuid AND entity_id::text=$2::text AND action='opportunity.stage_changed_by_automation'",
          [tenantIds[0], retryOpportunityId],
        );
        assert.equal(recoveredStageAudit.rows[0]?.total, 1);
      } finally {
        await fixture.query("DROP TRIGGER IF EXISTS crm05f_retry_fault ON public.opportunities");
        await fixture.query("DROP FUNCTION IF EXISTS public.crm05f_retry_fault()");
        await fixture.query("DROP SEQUENCE IF EXISTS public.crm05f_retry_fault_seq");
      }
      const duplicateStageEventId = randomUUID();
      await fixture.query("BEGIN");
      await fixture.query("SET LOCAL ROLE bdc");
      await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantIds[0]]);
      await fixture.query(
        "INSERT INTO public.automation_event_outbox (id,tenant_id,event_type,origin,actor_type,actor_id,entity_type,entity_id,payload) VALUES ($1::uuid,$2::uuid,'opportunity.created','crm','user','crm05f-stage-idempotency-e2e','opportunity',$3::uuid,jsonb_build_object('stage','new'))",
        [duplicateStageEventId, tenantIds[0], opportunityId],
      );
      await fixture.query("COMMIT");
      const duplicateStageWorker = new AutomationEngineWorker(apiPool, 20);
      await duplicateStageWorker.start();
      let duplicateStageResults: { total: number; changed: number } | undefined;
      try {
        for (let attempt = 0; attempt < 100; attempt++) {
          duplicateStageResults = (
            await fixture.query<{ total: number; changed: number }>(
              "SELECT COUNT(*)::int AS total,COUNT(*) FILTER (WHERE s.output_snapshot->>'changed'='true')::int AS changed FROM public.automation_runs r JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.entity_id=$3::uuid AND e.event_type='opportunity.created' AND s.node_id=$4::uuid AND s.status='succeeded'",
              [tenantIds[0], created.workflow.id, opportunityId, actionId],
            )
          ).rows[0];
          if (duplicateStageResults?.total === 2) break;
          await new Promise((resolve) => setTimeout(resolve, 40));
        }
      } finally {
        await duplicateStageWorker.stop();
      }
      assert.deepEqual(
        duplicateStageResults,
        { total: 2, changed: 1 },
        "repeated stage actions change and audit the opportunity once",
      );
      const stageAudit = await fixture.query<{ total: number }>(
        "SELECT COUNT(*)::int AS total FROM public.admin_audit_events WHERE target_tenant_id=$1::uuid AND entity_id::text=$2::text AND action='opportunity.stage_changed_by_automation'",
        [tenantIds[0], opportunityId],
      );
      assert.equal(stageAudit.rows[0]?.total, 1);
      const contactId = randomUUID();
      const tagTriggerId = randomUUID();
      const tagActionId = randomUUID();
      const tagEndId = randomUUID();
      const tagDefinition = {
        schemaVersion: 1,
        name: "Contacto nuevo con etiqueta",
        nodes: [
          {
            id: tagTriggerId,
            type: "trigger.event",
            position: { x: 0, y: 0 },
            config: { eventType: "contact.created" },
          },
          {
            id: tagActionId,
            type: "contact.manage_tag",
            position: { x: 300, y: 0 },
            config: { action: "add", tag: "seguimiento" },
          },
          {
            id: tagEndId,
            type: "flow.end",
            position: { x: 600, y: 0 },
            config: { outcome: "complete" },
          },
        ],
        edges: [
          {
            id: randomUUID(),
            source: tagTriggerId,
            sourcePort: "next",
            target: tagActionId,
            targetPort: "in",
          },
          {
            id: randomUUID(),
            source: tagActionId,
            sourcePort: "next",
            target: tagEndId,
            targetPort: "in",
          },
        ],
      };
      const saveTagDraft = await request(
        port,
        tokens[0]!,
        `/auth/automation/workflows/${created.workflow.id}/draft?dealerId=${tenantIds[0]}`,
        {
          method: "PUT",
          body: JSON.stringify({
            dealerId: tenantIds[0],
            name: tagDefinition.name,
            definition: tagDefinition,
            expectedRevision: 3,
          }),
        },
      );
      assert.equal(saveTagDraft.status, 200);
      const publishTag = await request(
        port,
        tokens[0]!,
        `/auth/automation/workflows/${created.workflow.id}/publish`,
        { method: "POST", body: JSON.stringify({ dealerId: tenantIds[0], expectedRevision: 4 }) },
      );
      assert.equal(publishTag.status, 200);
      await fixture.query("BEGIN");
      await fixture.query("SET LOCAL ROLE bdc");
      await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantIds[0]]);
      await fixture.query(
        "INSERT INTO public.contacts (id,tenant_id,provider_contact_id,display_name) VALUES ($1::uuid,$2::uuid,$3,'CRM-05 tag test')",
        [contactId, tenantIds[0], `manual:${randomUUID()}`],
      );
      await fixture.query("COMMIT");
      const tagWorker = new AutomationEngineWorker(apiPool, 20);
      await tagWorker.start();
      let tagExecution: { status: string; step_status: string | null } | undefined;
      try {
        for (let attempt = 0; attempt < 80; attempt++) {
          tagExecution = (
            await fixture.query<{ status: string; step_status: string | null }>(
              `SELECT r.status,s.status AS step_status FROM public.automation_runs r
             JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id
             LEFT JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id AND s.node_id=$3::uuid
            WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.entity_id=$4::uuid ORDER BY r.generation DESC LIMIT 1`,
              [tenantIds[0], created.workflow.id, tagActionId, contactId],
            )
          ).rows[0];
          if (tagExecution?.status === "succeeded") break;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      } finally {
        await tagWorker.stop();
      }
      assert.deepEqual(tagExecution, { status: "succeeded", step_status: "succeeded" });
      const taggedContact = await fixture.query<{ tags: string[] }>(
        "SELECT tags FROM public.contacts WHERE tenant_id=$1::uuid AND id=$2::uuid",
        [tenantIds[0], contactId],
      );
      assert.deepEqual(taggedContact.rows[0]?.tags, ["seguimiento"]);
      const duplicateTagEventId = randomUUID();
      await fixture.query("BEGIN");
      await fixture.query("SET LOCAL ROLE bdc");
      await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantIds[0]]);
      await fixture.query(
        "INSERT INTO public.automation_event_outbox (id,tenant_id,event_type,origin,actor_type,actor_id,entity_type,entity_id,payload) VALUES ($1::uuid,$2::uuid,'contact.created','crm','user','crm05f-tag-idempotency-e2e','contact',$3::uuid,jsonb_build_object('source','manual'))",
        [duplicateTagEventId, tenantIds[0], contactId],
      );
      await fixture.query("COMMIT");
      const duplicateTagWorker = new AutomationEngineWorker(apiPool, 20);
      await duplicateTagWorker.start();
      let duplicateTagResults: { total: number; changed: number } | undefined;
      try {
        for (let attempt = 0; attempt < 100; attempt++) {
          duplicateTagResults = (
            await fixture.query<{ total: number; changed: number }>(
              "SELECT COUNT(*)::int AS total,COUNT(*) FILTER (WHERE s.output_snapshot->>'changed'='true')::int AS changed FROM public.automation_runs r JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.entity_id=$3::uuid AND e.event_type='contact.created' AND s.node_id=$4::uuid AND s.status='succeeded'",
              [tenantIds[0], created.workflow.id, contactId, tagActionId],
            )
          ).rows[0];
          if (duplicateTagResults?.total === 2) break;
          await new Promise((resolve) => setTimeout(resolve, 40));
        }
      } finally {
        await duplicateTagWorker.stop();
      }
      assert.deepEqual(
        duplicateTagResults,
        { total: 2, changed: 1 },
        "repeated tag actions change and audit the contact once",
      );
      const tagAudit = await fixture.query<{ total: number }>(
        "SELECT COUNT(*)::int AS total FROM public.admin_audit_events WHERE target_tenant_id=$1::uuid AND entity_id::text=$2::text AND action='contact.tag_added_by_automation'",
        [tenantIds[0], contactId],
      );
      assert.equal(tagAudit.rows[0]?.total, 1);
      const otherTenantContact = await fixture.query(
        "SELECT 1 FROM public.contacts WHERE tenant_id=$1::uuid AND id=$2::uuid",
        [tenantIds[1], contactId],
      );
      assert.equal(otherTenantContact.rowCount, 0);

      const removeDefinition = {
        ...tagDefinition,
        name: "Quitar etiqueta al editar contacto",
        nodes: tagDefinition.nodes.map((node) =>
          node.id === tagTriggerId
            ? { ...node, config: { eventType: "contact.updated" } }
            : node.id === tagActionId
              ? { ...node, config: { action: "remove", tag: "seguimiento" } }
              : node,
        ),
      };
      const saveRemoveDraft = await request(
        port,
        tokens[0]!,
        `/auth/automation/workflows/${created.workflow.id}/draft?dealerId=${tenantIds[0]}`,
        {
          method: "PUT",
          body: JSON.stringify({
            dealerId: tenantIds[0],
            name: removeDefinition.name,
            definition: removeDefinition,
            expectedRevision: 4,
          }),
        },
      );
      assert.equal(saveRemoveDraft.status, 200);
      const publishRemove = await request(
        port,
        tokens[0]!,
        `/auth/automation/workflows/${created.workflow.id}/publish`,
        { method: "POST", body: JSON.stringify({ dealerId: tenantIds[0], expectedRevision: 5 }) },
      );
      assert.equal(publishRemove.status, 200);
      await fixture.query("BEGIN");
      await fixture.query("SET LOCAL ROLE bdc");
      await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantIds[0]]);
      await fixture.query(
        "UPDATE public.contacts SET display_name='CRM-05 tag test updated' WHERE tenant_id=$1::uuid AND id=$2::uuid",
        [tenantIds[0], contactId],
      );
      await fixture.query("COMMIT");
      const removeWorker = new AutomationEngineWorker(apiPool, 20);
      await removeWorker.start();
      let removeExecution: { status: string; step_status: string | null } | undefined;
      try {
        for (let attempt = 0; attempt < 80; attempt++) {
          removeExecution = (
            await fixture.query<{ status: string; step_status: string | null }>(
              `SELECT r.status,s.status AS step_status FROM public.automation_runs r
             JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id
             LEFT JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id AND s.node_id=$3::uuid
            WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.entity_id=$4::uuid AND e.event_type='contact.updated' ORDER BY r.generation DESC LIMIT 1`,
              [tenantIds[0], created.workflow.id, tagActionId, contactId],
            )
          ).rows[0];
          if (removeExecution?.status === "succeeded") break;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      } finally {
        await removeWorker.stop();
      }
      assert.deepEqual(removeExecution, { status: "succeeded", step_status: "succeeded" });
      const untaggedContact = await fixture.query<{ tags: string[] }>(
        "SELECT tags FROM public.contacts WHERE tenant_id=$1::uuid AND id=$2::uuid",
        [tenantIds[0], contactId],
      );
      assert.deepEqual(untaggedContact.rows[0]?.tags, []);

      const fieldTriggerId = randomUUID();
      const fieldActionId = randomUUID();
      const fieldEndId = randomUUID();
      const fieldDefinition = {
        schemaVersion: 1,
        name: "Definir idioma de contacto",
        nodes: [
          {
            id: fieldTriggerId,
            type: "trigger.event",
            position: { x: 0, y: 0 },
            config: { eventType: "contact.updated" },
          },
          {
            id: fieldActionId,
            type: "contact.update_field",
            position: { x: 300, y: 0 },
            config: { field: "preferredLanguage", value: "es" },
          },
          {
            id: fieldEndId,
            type: "flow.end",
            position: { x: 600, y: 0 },
            config: { outcome: "complete" },
          },
        ],
        edges: [
          {
            id: randomUUID(),
            source: fieldTriggerId,
            sourcePort: "next",
            target: fieldActionId,
            targetPort: "in",
          },
          {
            id: randomUUID(),
            source: fieldActionId,
            sourcePort: "next",
            target: fieldEndId,
            targetPort: "in",
          },
        ],
      };
      const saveFieldDraft = await request(
        port,
        tokens[0]!,
        `/auth/automation/workflows/${created.workflow.id}/draft?dealerId=${tenantIds[0]}`,
        {
          method: "PUT",
          body: JSON.stringify({
            dealerId: tenantIds[0],
            name: fieldDefinition.name,
            definition: fieldDefinition,
            expectedRevision: 5,
          }),
        },
      );
      assert.equal(saveFieldDraft.status, 200);
      const publishField = await request(
        port,
        tokens[0]!,
        `/auth/automation/workflows/${created.workflow.id}/publish`,
        { method: "POST", body: JSON.stringify({ dealerId: tenantIds[0], expectedRevision: 6 }) },
      );
      assert.equal(publishField.status, 200);
      await fixture.query("BEGIN");
      await fixture.query("SET LOCAL ROLE bdc");
      await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantIds[0]]);
      await fixture.query(
        "UPDATE public.contacts SET preferred_language='en' WHERE tenant_id=$1::uuid AND id=$2::uuid",
        [tenantIds[0], contactId],
      );
      await fixture.query("COMMIT");
      const fieldWorker = new AutomationEngineWorker(apiPool, 20);
      await fieldWorker.start();
      let fieldResults: { total: number; changed: number } | undefined;
      try {
        for (let attempt = 0; attempt < 80; attempt++) {
          fieldResults = (
            await fixture.query<{ total: number; changed: number }>(
              `SELECT COUNT(*)::int AS total,COUNT(*) FILTER (WHERE s.output_snapshot->>'changed'='true')::int AS changed
             FROM public.automation_runs r JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id
             JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id
            WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.entity_id=$3::uuid AND e.event_type='contact.updated'
              AND s.node_id=$4::uuid AND s.status='succeeded'`,
              [tenantIds[0], created.workflow.id, contactId, fieldActionId],
            )
          ).rows[0];
          if (fieldResults?.total >= 2 && fieldResults.changed === 1) break;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      } finally {
        await fieldWorker.stop();
      }
      assert.deepEqual(fieldResults, { total: 2, changed: 1 });
      const replayEventId = randomUUID();
      await fixture.query("BEGIN");
      await fixture.query("SET LOCAL ROLE bdc");
      await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantIds[0]]);
      await fixture.query(
        `INSERT INTO public.automation_event_outbox (id,tenant_id,event_type,origin,actor_type,actor_id,entity_type,entity_id,payload)
       VALUES ($1::uuid,$2::uuid,'contact.updated','crm','user','crm05f-idempotency-e2e','contact',$3::uuid,'{\"changedFields\":[\"preferredLanguage\"]}'::jsonb)`,
        [replayEventId, tenantIds[0], contactId],
      );
      await fixture.query("COMMIT");
      const replayWorker = new AutomationEngineWorker(apiPool, 20);
      await replayWorker.start();
      try {
        for (let attempt = 0; attempt < 80; attempt++) {
          fieldResults = (
            await fixture.query<{ total: number; changed: number }>(
              `SELECT COUNT(*)::int AS total,COUNT(*) FILTER (WHERE s.output_snapshot->>'changed'='true')::int AS changed
             FROM public.automation_runs r JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id
             JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id
            WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.entity_id=$3::uuid AND e.event_type='contact.updated'
              AND s.node_id=$4::uuid AND s.status='succeeded'`,
              [tenantIds[0], created.workflow.id, contactId, fieldActionId],
            )
          ).rows[0];
          if (fieldResults?.total === 3 && fieldResults.changed === 1) break;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      } finally {
        await replayWorker.stop();
      }
      const fieldRunDiagnostics = await fixture.query(
        "SELECT e.id::text AS event_id,e.origin,e.created_at,r.id::text AS run_id,r.status,s.output_snapshot AS step_output FROM public.automation_event_outbox e LEFT JOIN public.automation_runs r ON r.tenant_id=e.tenant_id AND r.event_id=e.id AND r.workflow_id=$2::uuid LEFT JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id AND s.node_id=$4::uuid WHERE e.tenant_id=$1::uuid AND e.entity_id=$3::uuid AND e.event_type=$5 ORDER BY e.created_at,e.id",
        [tenantIds[0], created.workflow.id, contactId, fieldActionId, "contact.updated"],
      );
      assert.deepEqual(
        fieldResults,
        { total: 3, changed: 1 },
        JSON.stringify(fieldRunDiagnostics.rows),
      );
      const updatedField = await fixture.query<{ preferred_language: string }>(
        "SELECT preferred_language FROM public.contacts WHERE tenant_id=$1::uuid AND id=$2::uuid",
        [tenantIds[0], contactId],
      );
      assert.equal(updatedField.rows[0]?.preferred_language, "es");
      const fieldAudit = await fixture.query<{ total: number }>(
        "SELECT COUNT(*)::int AS total FROM public.admin_audit_events WHERE target_tenant_id=$1::uuid AND entity_id::text=$2::text AND action='contact.field_updated_by_automation'",
        [tenantIds[0], contactId],
      );
      assert.equal(fieldAudit.rows[0]?.total, 1);

      const conversationId = randomUUID();
      const assignTriggerId = randomUUID();
      const assignActionId = randomUUID();
      const assignEndId = randomUUID();
      const assignmentDefinition = {
        schemaVersion: 1,
        name: "Asignar conversación",
        nodes: [
          {
            id: assignTriggerId,
            type: "trigger.event",
            position: { x: 0, y: 0 },
            config: { eventType: "conversation.assigned" },
          },
          {
            id: assignActionId,
            type: "conversation.assign",
            position: { x: 300, y: 0 },
            config: { assignedUserId: userIds[0] },
          },
          {
            id: assignEndId,
            type: "flow.end",
            position: { x: 600, y: 0 },
            config: { outcome: "complete" },
          },
        ],
        edges: [
          {
            id: randomUUID(),
            source: assignTriggerId,
            sourcePort: "next",
            target: assignActionId,
            targetPort: "in",
          },
          {
            id: randomUUID(),
            source: assignActionId,
            sourcePort: "next",
            target: assignEndId,
            targetPort: "in",
          },
        ],
      };
      const invalidAssignmentDefinition = {
        ...assignmentDefinition,
        nodes: assignmentDefinition.nodes.map((node) =>
          node.id === assignActionId ? { ...node, config: { assignedUserId: userIds[1] } } : node,
        ),
      };
      const saveInvalidAssignmentDraft = await request(
        port,
        tokens[0]!,
        `/auth/automation/workflows/${created.workflow.id}/draft?dealerId=${tenantIds[0]}`,
        {
          method: "PUT",
          body: JSON.stringify({
            dealerId: tenantIds[0],
            name: invalidAssignmentDefinition.name,
            definition: invalidAssignmentDefinition,
            expectedRevision: 6,
          }),
        },
      );
      assert.equal(saveInvalidAssignmentDraft.status, 200);
      const invalidAssignmentPublish = await request(
        port,
        tokens[0]!,
        `/auth/automation/workflows/${created.workflow.id}/publish`,
        { method: "POST", body: JSON.stringify({ dealerId: tenantIds[0], expectedRevision: 7 }) },
      );
      assert.equal(
        invalidAssignmentPublish.status,
        400,
        "a user from another dealer cannot be assigned by a workflow",
      );
      const saveAssignmentDraft = await request(
        port,
        tokens[0]!,
        `/auth/automation/workflows/${created.workflow.id}/draft?dealerId=${tenantIds[0]}`,
        {
          method: "PUT",
          body: JSON.stringify({
            dealerId: tenantIds[0],
            name: assignmentDefinition.name,
            definition: assignmentDefinition,
            expectedRevision: 7,
          }),
        },
      );
      assert.equal(saveAssignmentDraft.status, 200);
      const publishAssignment = await request(
        port,
        tokens[0]!,
        `/auth/automation/workflows/${created.workflow.id}/publish`,
        { method: "POST", body: JSON.stringify({ dealerId: tenantIds[0], expectedRevision: 8 }) },
      );
      assert.equal(publishAssignment.status, 200);
      await fixture.query("BEGIN");
      await fixture.query("SET LOCAL ROLE bdc");
      await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantIds[0]]);
      await fixture.query(
        "INSERT INTO public.conversations (id,tenant_id,contact_id,provider_conversation_id,channel,state) VALUES ($1::uuid,$2::uuid,$3::uuid,$4,'messenger','open')",
        [conversationId, tenantIds[0], contactId, `crm05f:${randomUUID()}`],
      );
      await fixture.query(
        `INSERT INTO public.automation_event_outbox (id,tenant_id,event_type,origin,actor_type,actor_id,entity_type,entity_id,payload)
       VALUES ($1::uuid,$2::uuid,'conversation.assigned','crm','user','crm05f-assign-e2e','conversation',$3::uuid,jsonb_build_object('contactId',$4::uuid,'previousAssigneeId',NULL,'assigneeId',NULL))`,
        [randomUUID(), tenantIds[0], conversationId, contactId],
      );
      await fixture.query("COMMIT");
      const assignmentWorker = new AutomationEngineWorker(apiPool, 20);
      await assignmentWorker.start();
      let assignmentResults: { total: number; changed: number } | undefined;
      try {
        for (let attempt = 0; attempt < 100; attempt++) {
          assignmentResults = (
            await fixture.query<{ total: number; changed: number }>(
              `SELECT COUNT(*)::int AS total,COUNT(*) FILTER (WHERE s.output_snapshot->>'changed'='true')::int AS changed
             FROM public.automation_runs r JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id
             JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id
            WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.entity_id=$3::uuid
              AND e.event_type='conversation.assigned' AND s.node_id=$4::uuid AND s.status='succeeded'`,
              [tenantIds[0], created.workflow.id, conversationId, assignActionId],
            )
          ).rows[0];
          if (assignmentResults?.total === 2 && assignmentResults.changed === 1) break;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      } finally {
        await assignmentWorker.stop();
      }
      const assignmentDiagnostics = await fixture.query(
        "SELECT r.status,r.last_error,e.status AS event_status,e.event_type,s.status AS step_status,s.error_message AS step_error FROM public.automation_runs r JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id LEFT JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.entity_id=$3::uuid",
        [tenantIds[0], created.workflow.id, conversationId],
      );
      assert.deepEqual(
        assignmentResults,
        { total: 2, changed: 1 },
        `the assignment event raised by the action is idempotent; runs=${JSON.stringify(assignmentDiagnostics.rows)}`,
      );
      const assignedConversation = await fixture.query<{ assigned_user_id: string }>(
        "SELECT assigned_user_id::text FROM public.conversations WHERE tenant_id=$1::uuid AND id=$2::uuid",
        [tenantIds[0], conversationId],
      );
      assert.equal(assignedConversation.rows[0]?.assigned_user_id, userIds[0]);
      const assignmentAudit = await fixture.query<{ total: number }>(
        "SELECT COUNT(*)::int AS total FROM public.admin_audit_events WHERE target_tenant_id=$1::uuid AND entity_id::text=$2::text AND action='conversation.assigned_by_automation'",
        [tenantIds[0], conversationId],
      );
      assert.equal(assignmentAudit.rows[0]?.total, 1);

      for (const name of ["David", "Hugo", "Ericka", "Edgar"]) {
        const advisorId = randomUUID();
        roundRobinAdvisorIds.push(advisorId);
        await fixture.query(
          "INSERT INTO public.app_users (id,email,display_name,account_type,status) VALUES ($1,$2,$3,'user','active')",
          [advisorId, `round-${name.toLowerCase()}-${advisorId}@example.test`, name],
        );
        await fixture.query(
          "INSERT INTO public.user_tenant_memberships (user_id,tenant_id,role) VALUES ($1,$2,'advisor')",
          [advisorId, tenantIds[0]],
        );
      }
      const roundCreate = await request(port, tokens[0]!, "/auth/automation/workflows", {
        method: "POST",
        body: JSON.stringify({ dealerId: tenantIds[0], name: "Mensajes entrantes en ronda" }),
      });
      assert.equal(roundCreate.status, 201, await roundCreate.clone().text());
      const roundWorkflowId = ((await roundCreate.json()) as { workflow: { id: string } }).workflow
        .id;
      const roundTriggerId = randomUUID(),
        roundActionId = randomUUID(),
        roundEndId = randomUUID();
      const roundDefinition = {
        schemaVersion: 1,
        name: "Mensajes entrantes en ronda",
        nodes: [
          {
            id: roundTriggerId,
            type: "trigger.event",
            position: { x: 0, y: 0 },
            config: { eventType: "message.received" },
          },
          {
            id: roundActionId,
            type: "conversation.assign_round_robin",
            position: { x: 300, y: 0 },
            config: { advisorIds: roundRobinAdvisorIds },
          },
          {
            id: roundEndId,
            type: "flow.end",
            position: { x: 600, y: 0 },
            config: { outcome: "complete" },
          },
        ],
        edges: [
          {
            id: randomUUID(),
            source: roundTriggerId,
            sourcePort: "next",
            target: roundActionId,
            targetPort: "in",
          },
          {
            id: randomUUID(),
            source: roundActionId,
            sourcePort: "next",
            target: roundEndId,
            targetPort: "in",
          },
        ],
      };
      const roundDraft = await request(
        port,
        tokens[0]!,
        `/auth/automation/workflows/${roundWorkflowId}/draft?dealerId=${tenantIds[0]}`,
        {
          method: "PUT",
          body: JSON.stringify({
            dealerId: tenantIds[0],
            name: roundDefinition.name,
            definition: roundDefinition,
            expectedRevision: 1,
          }),
        },
      );
      assert.equal(roundDraft.status, 200, await roundDraft.clone().text());
      const roundPublished = await request(
        port,
        tokens[0]!,
        `/auth/automation/workflows/${roundWorkflowId}/publish`,
        { method: "POST", body: JSON.stringify({ dealerId: tenantIds[0], expectedRevision: 2 }) },
      );
      assert.equal(roundPublished.status, 200, await roundPublished.clone().text());
      for (let index = 0; index < 5; index++) {
        const roundConversationId = randomUUID();
        await fixture.query(
          "INSERT INTO public.conversations (id,tenant_id,contact_id,provider_conversation_id,channel,state) VALUES ($1::uuid,$2::uuid,$3::uuid,$4,'messenger','open')",
          [roundConversationId, tenantIds[0], contactId, `round:${roundConversationId}`],
        );
        const insertedMessage = await fixture.query<{ id: string }>(
          "INSERT INTO public.messages (tenant_id,conversation_id,direction,sender_type,content,status) VALUES ($1::uuid,$2::uuid,'inbound','client',$3,'received') RETURNING id::text AS id",
          [tenantIds[0], roundConversationId, `Mensaje ${index + 1}`],
        );
        const messageId = insertedMessage.rows[0]!.id;
        const worker = new AutomationEngineWorker(apiPool, 20);
        await worker.start();
        try {
          let assigned: string | null = null;
          for (let attempt = 0; attempt < 150; attempt++) {
            const run = await fixture.query<{ assigned: string }>(
              `SELECT s.output_snapshot->>'assignedUserId' AS assigned FROM public.automation_runs r
             JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id
             JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id
             WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.entity_id=$3::uuid AND s.node_id=$4::uuid AND s.status='succeeded'`,
              [tenantIds[0], roundWorkflowId, messageId, roundActionId],
            );
            assigned = run.rows[0]?.assigned ?? null;
            if (assigned) break;
            await new Promise((resolve) => setTimeout(resolve, 30));
          }
          assert.equal(
            assigned,
            roundRobinAdvisorIds[index % 4],
            `round ${index + 1} follows David, Hugo, Ericka, Edgar, David`,
          );
        } finally {
          await worker.stop();
        }
        const conversation = await fixture.query<{ assigned_user_id: string }>(
          "SELECT assigned_user_id::text FROM public.conversations WHERE id=$1::uuid AND tenant_id=$2::uuid",
          [roundConversationId, tenantIds[0]],
        );
        assert.equal(conversation.rows[0]?.assigned_user_id, roundRobinAdvisorIds[index % 4]);
      }
      const cursor = await fixture.query<{ next: number }>(
        "SELECT (round_robin_state->>$2)::int AS next FROM public.automation_workflows WHERE tenant_id=$1::uuid AND id=$3::uuid",
        [tenantIds[0], roundActionId, roundWorkflowId],
      );
      assert.equal(cursor.rows[0]?.next, 1, "the next turn persists after worker restarts");

      const singleAdvisorDefinition = {
        ...roundDefinition,
        nodes: roundDefinition.nodes.map((node) =>
          node.id === roundActionId
            ? { ...node, config: { advisorIds: [roundRobinAdvisorIds[0]!] } }
            : node,
        ),
      };
      const singleDraft = await request(
        port,
        tokens[0]!,
        `/auth/automation/workflows/${roundWorkflowId}/draft?dealerId=${tenantIds[0]}`,
        {
          method: "PUT",
          body: JSON.stringify({
            dealerId: tenantIds[0],
            name: singleAdvisorDefinition.name,
            definition: singleAdvisorDefinition,
            expectedRevision: 2,
          }),
        },
      );
      assert.equal(singleDraft.status, 200, await singleDraft.clone().text());
      const singlePublished = await request(
        port,
        tokens[0]!,
        `/auth/automation/workflows/${roundWorkflowId}/publish`,
        { method: "POST", body: JSON.stringify({ dealerId: tenantIds[0], expectedRevision: 3 }) },
      );
      assert.equal(singlePublished.status, 200, await singlePublished.clone().text());
      for (let index = 0; index < 2; index++) {
        const singleConversationId = randomUUID();
        await fixture.query(
          "INSERT INTO public.conversations (id,tenant_id,contact_id,provider_conversation_id,channel,state) VALUES ($1::uuid,$2::uuid,$3::uuid,$4,'messenger','open')",
          [singleConversationId, tenantIds[0], contactId, `single-round:${singleConversationId}`],
        );
        const inserted = await fixture.query<{ id: string }>(
          "INSERT INTO public.messages (tenant_id,conversation_id,direction,sender_type,content,status) VALUES ($1::uuid,$2::uuid,'inbound','client',$3,'received') RETURNING id::text AS id",
          [tenantIds[0], singleConversationId, `Mensaje de asesor único ${index + 1}`],
        );
        const worker = new AutomationEngineWorker(apiPool, 20);
        await worker.start();
        try {
          let assigned: string | null = null;
          for (let attempt = 0; attempt < 150; attempt++) {
            const result = await fixture.query<{ assigned: string }>(
              `SELECT s.output_snapshot->>'assignedUserId' AS assigned FROM public.automation_runs r JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.entity_id=$3::uuid AND s.node_id=$4::uuid AND s.status='succeeded'`,
              [tenantIds[0], roundWorkflowId, inserted.rows[0]!.id, roundActionId],
            );
            assigned = result.rows[0]?.assigned ?? null;
            if (assigned) break;
            await new Promise((resolve) => setTimeout(resolve, 30));
          }
          assert.equal(
            assigned,
            roundRobinAdvisorIds[0],
            "one active advisor receives every new message",
          );
        } finally {
          await worker.stop();
        }
      }
      const singleCursor = await fixture.query<{ next: number }>(
        "SELECT (round_robin_state->>$2)::int AS next FROM public.automation_workflows WHERE tenant_id=$1::uuid AND id=$3::uuid",
        [tenantIds[0], roundActionId, roundWorkflowId],
      );
      assert.equal(
        singleCursor.rows[0]?.next,
        0,
        "single-advisor rounds always wrap to the same advisor",
      );

      const restoredDraft = await request(
        port,
        tokens[0]!,
        `/auth/automation/workflows/${roundWorkflowId}/draft?dealerId=${tenantIds[0]}`,
        {
          method: "PUT",
          body: JSON.stringify({
            dealerId: tenantIds[0],
            name: roundDefinition.name,
            definition: roundDefinition,
            expectedRevision: 3,
          }),
        },
      );
      assert.equal(restoredDraft.status, 200, await restoredDraft.clone().text());
      const restoredPublished = await request(
        port,
        tokens[0]!,
        `/auth/automation/workflows/${roundWorkflowId}/publish`,
        { method: "POST", body: JSON.stringify({ dealerId: tenantIds[0], expectedRevision: 4 }) },
      );
      assert.equal(restoredPublished.status, 200, await restoredPublished.clone().text());
      await fixture.query(
        "UPDATE public.app_users SET status='disabled' WHERE id=ANY($1::uuid[])",
        [roundRobinAdvisorIds.slice(1)],
      );
      try {
        for (let index = 0; index < 2; index++) {
          const activeConversationId = randomUUID();
          await fixture.query(
            "INSERT INTO public.conversations (id,tenant_id,contact_id,provider_conversation_id,channel,state) VALUES ($1::uuid,$2::uuid,$3::uuid,$4,'messenger','open')",
            [activeConversationId, tenantIds[0], contactId, `active-round:${activeConversationId}`],
          );
          const inserted = await fixture.query<{ id: string }>(
            "INSERT INTO public.messages (tenant_id,conversation_id,direction,sender_type,content,status) VALUES ($1::uuid,$2::uuid,'inbound','client',$3,'received') RETURNING id::text AS id",
            [tenantIds[0], activeConversationId, `Mensaje con solo un asesor activo ${index + 1}`],
          );
          const worker = new AutomationEngineWorker(apiPool, 20);
          await worker.start();
          try {
            let assigned: string | null = null;
            for (let attempt = 0; attempt < 150; attempt++) {
              const result = await fixture.query<{ assigned: string }>(
                `SELECT s.output_snapshot->>'assignedUserId' AS assigned FROM public.automation_runs r JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.entity_id=$3::uuid AND s.node_id=$4::uuid AND s.status='succeeded'`,
                [tenantIds[0], roundWorkflowId, inserted.rows[0]!.id, roundActionId],
              );
              assigned = result.rows[0]?.assigned ?? null;
              if (assigned) break;
              await new Promise((resolve) => setTimeout(resolve, 30));
            }
            assert.equal(
              assigned,
              roundRobinAdvisorIds[0],
              "inactive advisors are skipped and the sole active advisor receives every message",
            );
          } finally {
            await worker.stop();
          }
        }
      } finally {
        await fixture.query(
          "UPDATE public.app_users SET status='active' WHERE id=ANY($1::uuid[])",
          [roundRobinAdvisorIds.slice(1)],
        );
      }

      const oppAssignTriggerId = randomUUID();
      const oppAssignActionId = randomUUID();
      const oppAssignEndId = randomUUID();
      const opportunityAssignment = {
        schemaVersion: 1,
        name: "Asignar oportunidad",
        nodes: [
          {
            id: oppAssignTriggerId,
            type: "trigger.event",
            position: { x: 0, y: 0 },
            config: { eventType: "opportunity.assigned" },
          },
          {
            id: oppAssignActionId,
            type: "opportunity.assign",
            position: { x: 300, y: 0 },
            config: { assignedUserId: userIds[0] },
          },
          {
            id: oppAssignEndId,
            type: "flow.end",
            position: { x: 600, y: 0 },
            config: { outcome: "complete" },
          },
        ],
        edges: [
          {
            id: randomUUID(),
            source: oppAssignTriggerId,
            sourcePort: "next",
            target: oppAssignActionId,
            targetPort: "in",
          },
          {
            id: randomUUID(),
            source: oppAssignActionId,
            sourcePort: "next",
            target: oppAssignEndId,
            targetPort: "in",
          },
        ],
      };
      const invalidOpportunityAssignment = {
        ...opportunityAssignment,
        nodes: opportunityAssignment.nodes.map((node) =>
          node.id === oppAssignActionId
            ? { ...node, config: { assignedUserId: userIds[1] } }
            : node,
        ),
      };
      const saveInvalidOpportunityAssignment = await request(
        port,
        tokens[0]!,
        `/auth/automation/workflows/${created.workflow.id}/draft?dealerId=${tenantIds[0]}`,
        {
          method: "PUT",
          body: JSON.stringify({
            dealerId: tenantIds[0],
            name: invalidOpportunityAssignment.name,
            definition: invalidOpportunityAssignment,
            expectedRevision: 8,
          }),
        },
      );
      assert.equal(saveInvalidOpportunityAssignment.status, 200);
      const publishInvalidOpportunityAssignment = await request(
        port,
        tokens[0]!,
        `/auth/automation/workflows/${created.workflow.id}/publish`,
        { method: "POST", body: JSON.stringify({ dealerId: tenantIds[0], expectedRevision: 9 }) },
      );
      assert.equal(
        publishInvalidOpportunityAssignment.status,
        400,
        "a user from another dealer cannot be assigned to an opportunity",
      );
      const saveOpportunityAssignment = await request(
        port,
        tokens[0]!,
        `/auth/automation/workflows/${created.workflow.id}/draft?dealerId=${tenantIds[0]}`,
        {
          method: "PUT",
          body: JSON.stringify({
            dealerId: tenantIds[0],
            name: opportunityAssignment.name,
            definition: opportunityAssignment,
            expectedRevision: 9,
          }),
        },
      );
      assert.equal(saveOpportunityAssignment.status, 200);
      const publishOpportunityAssignment = await request(
        port,
        tokens[0]!,
        `/auth/automation/workflows/${created.workflow.id}/publish`,
        { method: "POST", body: JSON.stringify({ dealerId: tenantIds[0], expectedRevision: 10 }) },
      );
      assert.equal(publishOpportunityAssignment.status, 200);
      await fixture.query("BEGIN");
      await fixture.query("SET LOCAL ROLE bdc");
      await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantIds[0]]);
      await fixture.query(
        `INSERT INTO public.automation_event_outbox (id,tenant_id,event_type,origin,actor_type,actor_id,entity_type,entity_id,payload)
       VALUES ($1::uuid,$2::uuid,'opportunity.assigned','crm','user','crm05f-opp-assign-e2e','opportunity',$3::uuid,jsonb_build_object('previousAssigneeId',NULL,'assigneeId',NULL))`,
        [randomUUID(), tenantIds[0], opportunityId],
      );
      await fixture.query("COMMIT");
      const opportunityAssignmentWorker = new AutomationEngineWorker(apiPool, 20);
      await opportunityAssignmentWorker.start();
      let opportunityAssignmentResults: { total: number; changed: number } | undefined;
      try {
        for (let attempt = 0; attempt < 100; attempt++) {
          opportunityAssignmentResults = (
            await fixture.query<{ total: number; changed: number }>(
              `SELECT COUNT(*)::int AS total,COUNT(*) FILTER (WHERE s.output_snapshot->>'changed'='true')::int AS changed
             FROM public.automation_runs r JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id
             JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id
            WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.entity_id=$3::uuid
              AND e.event_type='opportunity.assigned' AND s.node_id=$4::uuid AND s.status='succeeded'`,
              [tenantIds[0], created.workflow.id, opportunityId, oppAssignActionId],
            )
          ).rows[0];
          if (
            opportunityAssignmentResults?.total === 2 &&
            opportunityAssignmentResults.changed === 1
          )
            break;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      } finally {
        await opportunityAssignmentWorker.stop();
      }
      assert.deepEqual(
        opportunityAssignmentResults,
        { total: 2, changed: 1 },
        "the opportunity assignment event raised by the action is idempotent",
      );
      const assignedOpportunity = await fixture.query<{ assigned_user_id: string }>(
        "SELECT assigned_user_id::text FROM public.opportunities WHERE tenant_id=$1::uuid AND id=$2::uuid",
        [tenantIds[0], opportunityId],
      );
      assert.equal(assignedOpportunity.rows[0]?.assigned_user_id, userIds[0]);
      const opportunityAssignmentAudit = await fixture.query<{ total: number }>(
        "SELECT COUNT(*)::int AS total FROM public.admin_audit_events WHERE target_tenant_id=$1::uuid AND entity_id::text=$2::text AND action='opportunity.assigned_by_automation'",
        [tenantIds[0], opportunityId],
      );
      assert.equal(opportunityAssignmentAudit.rows[0]?.total, 1);

      const appointmentId = randomUUID();
      const appointmentTriggerId = randomUUID();
      const appointmentActionId = randomUUID();
      const appointmentEndId = randomUUID();
      const appointmentDefinition = {
        schemaVersion: 1,
        name: "Confirmar cita",
        nodes: [
          {
            id: appointmentTriggerId,
            type: "trigger.event",
            position: { x: 0, y: 0 },
            config: { eventType: "appointment.status_changed" },
          },
          {
            id: appointmentActionId,
            type: "appointment.update_status",
            position: { x: 300, y: 0 },
            config: { status: "confirmed" },
          },
          {
            id: appointmentEndId,
            type: "flow.end",
            position: { x: 600, y: 0 },
            config: { outcome: "complete" },
          },
        ],
        edges: [
          {
            id: randomUUID(),
            source: appointmentTriggerId,
            sourcePort: "next",
            target: appointmentActionId,
            targetPort: "in",
          },
          {
            id: randomUUID(),
            source: appointmentActionId,
            sourcePort: "next",
            target: appointmentEndId,
            targetPort: "in",
          },
        ],
      };
      const saveAppointmentDraft = await request(
        port,
        tokens[0]!,
        `/auth/automation/workflows/${created.workflow.id}/draft?dealerId=${tenantIds[0]}`,
        {
          method: "PUT",
          body: JSON.stringify({
            dealerId: tenantIds[0],
            name: appointmentDefinition.name,
            definition: appointmentDefinition,
            expectedRevision: 10,
          }),
        },
      );
      assert.equal(saveAppointmentDraft.status, 200);
      const publishAppointment = await request(
        port,
        tokens[0]!,
        `/auth/automation/workflows/${created.workflow.id}/publish`,
        { method: "POST", body: JSON.stringify({ dealerId: tenantIds[0], expectedRevision: 11 }) },
      );
      assert.equal(publishAppointment.status, 200);
      await fixture.query("BEGIN");
      await fixture.query("SET LOCAL ROLE bdc");
      await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantIds[0]]);
      await fixture.query(
        "INSERT INTO public.appointments (id,tenant_id,contact_id,title,starts_at,ends_at,status) VALUES ($1::uuid,$2::uuid,$3::uuid,'CRM-05 appointment status E2E',now()+interval '1 hour',now()+interval '2 hours','scheduled')",
        [appointmentId, tenantIds[0], contactId],
      );
      await fixture.query(
        `INSERT INTO public.automation_event_outbox (id,tenant_id,event_type,origin,actor_type,actor_id,entity_type,entity_id,payload)
       VALUES ($1::uuid,$2::uuid,'appointment.status_changed','crm','user','crm05f-appointment-status-e2e','appointment',$3::uuid,jsonb_build_object('contactId',$4::uuid,'previousStatus','scheduled','status','confirmed'))`,
        [randomUUID(), tenantIds[0], appointmentId, contactId],
      );
      await fixture.query("COMMIT");
      const appointmentStatusWorker = new AutomationEngineWorker(apiPool, 20);
      await appointmentStatusWorker.start();
      let appointmentResults: { total: number; changed: number } | undefined;
      try {
        for (let attempt = 0; attempt < 100; attempt++) {
          appointmentResults = (
            await fixture.query<{ total: number; changed: number }>(
              `SELECT COUNT(*)::int AS total,COUNT(*) FILTER (WHERE s.output_snapshot->>'changed'='true')::int AS changed
             FROM public.automation_runs r JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id
             JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id
            WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.entity_id=$3::uuid
              AND e.event_type='appointment.status_changed' AND s.node_id=$4::uuid AND s.status='succeeded'`,
              [tenantIds[0], created.workflow.id, appointmentId, appointmentActionId],
            )
          ).rows[0];
          if (appointmentResults?.total === 2 && appointmentResults.changed === 1) break;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      } finally {
        await appointmentStatusWorker.stop();
      }
      assert.deepEqual(
        appointmentResults,
        { total: 2, changed: 1 },
        "the status event raised by the action is idempotent",
      );
      const updatedAppointment = await fixture.query<{ status: string }>(
        "SELECT status FROM public.appointments WHERE tenant_id=$1::uuid AND id=$2::uuid",
        [tenantIds[0], appointmentId],
      );
      assert.equal(updatedAppointment.rows[0]?.status, "confirmed");
      const appointmentAudit = await fixture.query<{ total: number }>(
        "SELECT COUNT(*)::int AS total FROM public.admin_audit_events WHERE target_tenant_id=$1::uuid AND entity_id::text=$2::text AND action='appointment.status_updated_by_automation'",
        [tenantIds[0], appointmentId],
      );
      assert.equal(appointmentAudit.rows[0]?.total, 1);

      const foreignAppointmentId = randomUUID();
      const foreignAppointmentEventId = randomUUID();
      await fixture.query("BEGIN");
      await fixture.query("SET LOCAL ROLE bdc");
      await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantIds[1]]);
      await fixture.query(
        "INSERT INTO public.appointments (id,tenant_id,title,starts_at,ends_at,status) VALUES ($1::uuid,$2::uuid,'Foreign appointment isolation E2E',now()+interval '1 hour',now()+interval '2 hours','scheduled')",
        [foreignAppointmentId, tenantIds[1]],
      );
      await fixture.query("COMMIT");
      await fixture.query("BEGIN");
      await fixture.query("SET LOCAL ROLE bdc");
      await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantIds[0]]);
      await fixture.query(
        `INSERT INTO public.automation_event_outbox (id,tenant_id,event_type,origin,actor_type,actor_id,entity_type,entity_id,payload)
       VALUES ($1::uuid,$2::uuid,'appointment.status_changed','crm','user','crm05f-appointment-isolation-e2e','appointment',$3::uuid,jsonb_build_object('previousStatus','scheduled','status','confirmed'))`,
        [foreignAppointmentEventId, tenantIds[0], foreignAppointmentId],
      );
      await fixture.query("COMMIT");
      const appointmentIsolationWorker = new AutomationEngineWorker(apiPool, 20);
      await appointmentIsolationWorker.start();
      let foreignAppointmentRun:
        { status: string; step_status: string | null; attempts: number } | undefined;
      try {
        for (let attempt = 0; attempt < 100; attempt++) {
          foreignAppointmentRun = (
            await fixture.query<{ status: string; step_status: string | null; attempts: number }>(
              `SELECT r.status,s.status AS step_status,r.attempts
             FROM public.automation_runs r JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id
             LEFT JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id AND s.node_id=$3::uuid
            WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.id=$4::uuid`,
              [tenantIds[0], created.workflow.id, appointmentActionId, foreignAppointmentEventId],
            )
          ).rows[0];
          if (foreignAppointmentRun?.step_status === "failed") break;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      } finally {
        await appointmentIsolationWorker.stop();
      }
      assert.equal(
        foreignAppointmentRun?.step_status,
        "failed",
        "the appointment action refuses a foreign-dealer appointment",
      );
      assert.ok((foreignAppointmentRun?.attempts ?? 0) >= 1);
      const foreignAppointment = await fixture.query<{ status: string }>(
        "SELECT status FROM public.appointments WHERE tenant_id=$1::uuid AND id=$2::uuid",
        [tenantIds[1], foreignAppointmentId],
      );
      assert.equal(
        foreignAppointment.rows[0]?.status,
        "scheduled",
        "a workflow from another dealer cannot mutate the appointment",
      );
      const foreignAppointmentAudit = await fixture.query<{ total: number }>(
        "SELECT COUNT(*)::int AS total FROM public.admin_audit_events WHERE target_tenant_id=$1::uuid AND entity_id::text=$2::text AND action='appointment.status_updated_by_automation'",
        [tenantIds[0], foreignAppointmentId],
      );
      assert.equal(foreignAppointmentAudit.rows[0]?.total, 0);

      const foreignContactId = randomUUID();
      const foreignOpportunityId = randomUUID();
      const foreignConversationId = randomUUID();
      await fixture.query("BEGIN");
      await fixture.query("SET LOCAL ROLE bdc");
      await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantIds[1]]);
      await fixture.query(
        "INSERT INTO public.contacts (id,tenant_id,provider_contact_id,display_name) VALUES ($1::uuid,$2::uuid,$3,'CRM-05 foreign contact')",
        [foreignContactId, tenantIds[1], `manual:${randomUUID()}`],
      );
      await fixture.query(
        "INSERT INTO public.opportunities (id,tenant_id,title,contact_name,amount_cents,stage) VALUES ($1::uuid,$2::uuid,'CRM-05 foreign opportunity','Foreign contact',125000,'new')",
        [foreignOpportunityId, tenantIds[1]],
      );
      await fixture.query(
        "INSERT INTO public.conversations (id,tenant_id,contact_id,provider_conversation_id,channel,state,read_at) VALUES ($1::uuid,$2::uuid,$3::uuid,$4,'messenger','open',NULL)",
        [foreignConversationId, tenantIds[1], foreignContactId, `crm05f:${randomUUID()}`],
      );
      await fixture.query("COMMIT");

      let workflowRevision = 11;

      async function assertForeignEntityActionRejected(input: {
        name: string;
        eventType: string;
        entityType: string;
        entityId: string;
        payload: Record<string, unknown>;
        actionType: string;
        config: Record<string, unknown>;
        verifyUnchanged: () => Promise<void>;
      }): Promise<void> {
        const triggerId = randomUUID();
        const actionId = randomUUID();
        const endId = randomUUID();
        const foreignEventId = randomUUID();
        const definition = {
          schemaVersion: 1,
          name: input.name,
          nodes: [
            {
              id: triggerId,
              type: "trigger.event",
              position: { x: 0, y: 0 },
              config: { eventType: input.eventType },
            },
            {
              id: actionId,
              type: input.actionType,
              position: { x: 300, y: 0 },
              config: input.config,
            },
            {
              id: endId,
              type: "flow.end",
              position: { x: 600, y: 0 },
              config: { outcome: "complete" },
            },
          ],
          edges: [
            {
              id: randomUUID(),
              source: triggerId,
              sourcePort: "next",
              target: actionId,
              targetPort: "in",
            },
            {
              id: randomUUID(),
              source: actionId,
              sourcePort: "next",
              target: endId,
              targetPort: "in",
            },
          ],
        };
        const save = await request(
          port,
          tokens[0]!,
          `/auth/automation/workflows/${created.workflow.id}/draft?dealerId=${tenantIds[0]}`,
          {
            method: "PUT",
            body: JSON.stringify({
              dealerId: tenantIds[0],
              name: definition.name,
              definition,
              expectedRevision: workflowRevision,
            }),
          },
        );
        assert.equal(save.status, 200, `save ${input.name}`);
        workflowRevision += 1;
        const publish = await request(
          port,
          tokens[0]!,
          `/auth/automation/workflows/${created.workflow.id}/publish`,
          {
            method: "POST",
            body: JSON.stringify({ dealerId: tenantIds[0], expectedRevision: workflowRevision }),
          },
        );
        assert.equal(publish.status, 200, `publish ${input.name}`);
        await fixture.query("BEGIN");
        await fixture.query("SET LOCAL ROLE bdc");
        await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantIds[0]]);
        await fixture.query(
          `INSERT INTO public.automation_event_outbox (id,tenant_id,event_type,origin,actor_type,actor_id,entity_type,entity_id,payload)
         VALUES ($1::uuid,$2::uuid,$3,'crm','user','crm05f-foreign-action-e2e',$4,$5::uuid,$6::jsonb)`,
          [
            foreignEventId,
            tenantIds[0],
            input.eventType,
            input.entityType,
            input.entityId,
            JSON.stringify(input.payload),
          ],
        );
        await fixture.query("COMMIT");
        const workerForAction = new AutomationEngineWorker(apiPool, 20);
        await workerForAction.start();
        let result:
          | {
              run_id: string;
              status: string;
              step_status: string | null;
              attempts: number;
              step_attempts: number;
            }
          | undefined;
        try {
          for (let attempt = 0; attempt < 100; attempt++) {
            result = (
              await fixture.query<{
                run_id: string;
                status: string;
                step_status: string | null;
                attempts: number;
                step_attempts: number;
              }>(
                `SELECT r.id::text AS run_id,r.status,s.status AS step_status,r.attempts,s.attempts AS step_attempts
               FROM public.automation_runs r JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id
               LEFT JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id AND s.node_id=$3::uuid
              WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.id=$4::uuid`,
                [tenantIds[0], created.workflow.id, actionId, foreignEventId],
              )
            ).rows[0];
            if (result?.step_status === "failed") break;
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
        } finally {
          await workerForAction.stop();
        }
        assert.equal(
          result?.step_status,
          "failed",
          `${input.actionType} must reject a foreign ${input.entityType}`,
        );
        assert.ok((result?.attempts ?? 0) >= 1);

        await fixture.query(
          "UPDATE public.automation_runs SET status='failed',attempts=4,finished_at=now(),updated_at=now() WHERE tenant_id=$1::uuid AND id=$2::uuid",
          [tenantIds[0], result!.run_id],
        );
        const retryResponse = await request(
          port,
          tokens[0]!,
          `/auth/automation/runs/${result!.run_id}/retry`,
          {
            method: "POST",
            body: JSON.stringify({ dealerId: tenantIds[0] }),
          },
        );
        assert.equal(
          retryResponse.status,
          200,
          `${input.actionType} supports retry after a failed action`,
        );
        assert.equal(
          ((await retryResponse.json()) as { run: { status: string } }).run.status,
          "queued",
        );
        const retryWorker = new AutomationEngineWorker(apiPool, 20);
        await retryWorker.start();
        try {
          for (let attempt = 0; attempt < 100; attempt++) {
            result = (
              await fixture.query<{
                run_id: string;
                status: string;
                step_status: string | null;
                attempts: number;
                step_attempts: number;
              }>(
                `SELECT r.id::text AS run_id,r.status,s.status AS step_status,r.attempts,s.attempts AS step_attempts
               FROM public.automation_runs r JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id
               LEFT JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id AND s.node_id=$3::uuid
              WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.id=$4::uuid`,
                [tenantIds[0], created.workflow.id, actionId, foreignEventId],
              )
            ).rows[0];
            if ((result?.step_attempts ?? 0) >= 2) break;
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
        } finally {
          await retryWorker.stop();
        }
        assert.equal(
          result?.step_status,
          "failed",
          `${input.actionType} keeps rejecting the foreign ${input.entityType} after retry`,
        );
        assert.ok(
          (result?.step_attempts ?? 0) >= 2,
          `${input.actionType} records the retried step`,
        );
        await input.verifyUnchanged();
        const actionAudit = await fixture.query<{ total: number }>(
          "SELECT COUNT(*)::int AS total FROM public.admin_audit_events WHERE target_tenant_id=$1::uuid AND entity_id::text=$2::text AND action LIKE '%_by_automation'",
          [tenantIds[0], input.entityId],
        );
        assert.equal(
          actionAudit.rows[0]?.total,
          0,
          `${input.actionType} must not audit changes to another dealer's entity, including after retry`,
        );
      }

      const foreignContact = async () =>
        fixture.query<{ display_name: string; tags: string[] }>(
          "SELECT display_name,tags FROM public.contacts WHERE tenant_id=$1::uuid AND id=$2::uuid",
          [tenantIds[1], foreignContactId],
        );
      await assertForeignEntityActionRejected({
        name: "Foreign contact tag guard",
        eventType: "contact.updated",
        entityType: "contact",
        entityId: foreignContactId,
        payload: { changedFields: ["displayName"] },
        actionType: "contact.manage_tag",
        config: { action: "add", tag: "unauthorized" },
        verifyUnchanged: async () =>
          assert.deepEqual((await foreignContact()).rows[0], {
            display_name: "CRM-05 foreign contact",
            tags: [],
          }),
      });
      await assertForeignEntityActionRejected({
        name: "Foreign contact field guard",
        eventType: "contact.updated",
        entityType: "contact",
        entityId: foreignContactId,
        payload: { changedFields: ["displayName"] },
        actionType: "contact.update_field",
        config: { field: "displayName", value: "Changed by foreign dealer" },
        verifyUnchanged: async () =>
          assert.deepEqual((await foreignContact()).rows[0], {
            display_name: "CRM-05 foreign contact",
            tags: [],
          }),
      });
      await assertForeignEntityActionRejected({
        name: "Foreign contact task guard",
        eventType: "contact.created",
        entityType: "contact",
        entityId: foreignContactId,
        payload: { source: "manual" },
        actionType: "task.create",
        config: {
          title: "Unauthorized task",
          description: "Must not be created cross-dealer",
          assignedUserId: null,
          dueInHours: 24,
        },
        verifyUnchanged: async () =>
          assert.equal(
            (
              await fixture.query<{ total: number }>(
                "SELECT COUNT(*)::int AS total FROM public.crm_tasks WHERE tenant_id=$1::uuid AND source_entity_type='contact' AND source_entity_id=$2::uuid",
                [tenantIds[0], foreignContactId],
              )
            ).rows[0]?.total,
            0,
          ),
      });
      await assertForeignEntityActionRejected({
        name: "Foreign opportunity stage guard",
        eventType: "opportunity.stage_changed",
        entityType: "opportunity",
        entityId: foreignOpportunityId,
        payload: { previousStage: "new", stage: "working" },
        actionType: "opportunity.update_stage",
        config: { stage: "won" },
        verifyUnchanged: async () =>
          assert.equal(
            (
              await fixture.query<{ stage: string }>(
                "SELECT stage FROM public.opportunities WHERE tenant_id=$1::uuid AND id=$2::uuid",
                [tenantIds[1], foreignOpportunityId],
              )
            ).rows[0]?.stage,
            "new",
          ),
      });
      await assertForeignEntityActionRejected({
        name: "Foreign opportunity assignment guard",
        eventType: "opportunity.assigned",
        entityType: "opportunity",
        entityId: foreignOpportunityId,
        payload: { previousAssigneeId: null, assigneeId: userIds[1] },
        actionType: "opportunity.assign",
        config: { assignedUserId: userIds[0] },
        verifyUnchanged: async () =>
          assert.equal(
            (
              await fixture.query<{ assigned_user_id: string | null }>(
                "SELECT assigned_user_id::text FROM public.opportunities WHERE tenant_id=$1::uuid AND id=$2::uuid",
                [tenantIds[1], foreignOpportunityId],
              )
            ).rows[0]?.assigned_user_id,
            null,
          ),
      });
      await assertForeignEntityActionRejected({
        name: "Foreign conversation assignment guard",
        eventType: "conversation.assigned",
        entityType: "conversation",
        entityId: foreignConversationId,
        payload: { contactId: foreignContactId, previousAssigneeId: null, assigneeId: null },
        actionType: "conversation.assign",
        config: { assignedUserId: userIds[0] },
        verifyUnchanged: async () =>
          assert.equal(
            (
              await fixture.query<{ assigned_user_id: string | null }>(
                "SELECT assigned_user_id::text FROM public.conversations WHERE tenant_id=$1::uuid AND id=$2::uuid",
                [tenantIds[1], foreignConversationId],
              )
            ).rows[0]?.assigned_user_id,
            null,
          ),
      });

      await assertForeignEntityActionRejected({
        name: "Foreign conversation read-state guard",
        eventType: "conversation.assigned",
        entityType: "conversation",
        entityId: foreignConversationId,
        payload: { contactId: foreignContactId, previousAssigneeId: null, assigneeId: null },
        actionType: "conversation.update_read_status",
        config: { isRead: true },
        verifyUnchanged: async () =>
          assert.equal(
            (
              await fixture.query<{ is_read: boolean }>(
                "SELECT read_at IS NOT NULL AS is_read FROM public.conversations WHERE tenant_id=$1::uuid AND id=$2::uuid",
                [tenantIds[1], foreignConversationId],
              )
            ).rows[0]?.is_read,
            false,
          ),
      });

      await fixture.query("CREATE SEQUENCE IF NOT EXISTS public.crm05f_retry_fault_seq");
      await fixture.query("GRANT USAGE, SELECT ON SEQUENCE public.crm05f_retry_fault_seq TO bdc");
      await fixture.query(
        "CREATE OR REPLACE FUNCTION public.crm05f_retry_fault() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.id::text=TG_ARGV[0] AND current_setting('app.automation_origin',true)='system' AND nextval('public.crm05f_retry_fault_seq')=1 THEN RAISE EXCEPTION 'CRM-05-F transient test failure'; END IF; RETURN NEW; END $$",
      );

      async function assertTransientActionRetry(input: {
        name: string;
        eventType: string;
        entityType: string;
        entityId: string;
        payload: Record<string, unknown>;
        actionType: string;
        config: Record<string, unknown>;
        table: "contacts" | "opportunities" | "conversations" | "appointments";
        auditAction: string;
        verifyBefore: () => Promise<void>;
        verifyAfter: () => Promise<void>;
      }): Promise<void> {
        const triggerId = randomUUID();
        const actionId = randomUUID();
        const endId = randomUUID();
        const outboxId = randomUUID();
        const definition = {
          schemaVersion: 1,
          name: input.name,
          nodes: [
            {
              id: triggerId,
              type: "trigger.event",
              position: { x: 0, y: 0 },
              config: { eventType: input.eventType },
            },
            {
              id: actionId,
              type: input.actionType,
              position: { x: 300, y: 0 },
              config: input.config,
            },
            {
              id: endId,
              type: "flow.end",
              position: { x: 600, y: 0 },
              config: { outcome: "complete" },
            },
          ],
          edges: [
            {
              id: randomUUID(),
              source: triggerId,
              sourcePort: "next",
              target: actionId,
              targetPort: "in",
            },
            {
              id: randomUUID(),
              source: actionId,
              sourcePort: "next",
              target: endId,
              targetPort: "in",
            },
          ],
        };
        const save = await request(
          port,
          tokens[0]!,
          "/auth/automation/workflows/" + created.workflow.id + "/draft?dealerId=" + tenantIds[0],
          {
            method: "PUT",
            body: JSON.stringify({
              dealerId: tenantIds[0],
              name: definition.name,
              definition,
              expectedRevision: workflowRevision,
            }),
          },
        );
        assert.equal(save.status, 200, "save transient retry workflow: " + input.name);
        workflowRevision += 1;
        const publish = await request(
          port,
          tokens[0]!,
          "/auth/automation/workflows/" + created.workflow.id + "/publish",
          {
            method: "POST",
            body: JSON.stringify({ dealerId: tenantIds[0], expectedRevision: workflowRevision }),
          },
        );
        assert.equal(publish.status, 200, "publish transient retry workflow: " + input.name);
        const auditBefore = (
          await fixture.query<{ total: number }>(
            "SELECT COUNT(*)::int AS total FROM public.admin_audit_events WHERE target_tenant_id=$1::uuid AND entity_id::text=$2::text AND action=$3",
            [tenantIds[0], input.entityId, input.auditAction],
          )
        ).rows[0]!.total;
        await fixture.query("BEGIN");
        await fixture.query("SET LOCAL ROLE bdc");
        await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantIds[0]]);
        await fixture.query(
          "INSERT INTO public.automation_event_outbox (id,tenant_id,event_type,origin,actor_type,actor_id,entity_type,entity_id,payload) VALUES ($1::uuid,$2::uuid,$3,'crm','user','crm05f-transient-retry',$4,$5::uuid,$6::jsonb)",
          [
            outboxId,
            tenantIds[0],
            input.eventType,
            input.entityType,
            input.entityId,
            JSON.stringify(input.payload),
          ],
        );
        await fixture.query("COMMIT");
        await fixture.query("DROP TRIGGER IF EXISTS crm05f_retry_fault ON public." + input.table);
        await fixture.query(
          "CREATE TRIGGER crm05f_retry_fault BEFORE UPDATE ON public." +
            input.table +
            " FOR EACH ROW EXECUTE FUNCTION public.crm05f_retry_fault('" +
            input.entityId +
            "')",
        );
        await fixture.query("SELECT setval('public.crm05f_retry_fault_seq',1,false)");
        try {
          const faultWorker = new AutomationEngineWorker(apiPool, 20);
          await faultWorker.start();
          let run:
            | { id: string; status: string; step_status: string | null; step_attempts: number }
            | undefined;
          try {
            for (let attempt = 0; attempt < 100; attempt++) {
              run = (
                await fixture.query<{
                  id: string;
                  status: string;
                  step_status: string | null;
                  step_attempts: number;
                }>(
                  "SELECT r.id::text AS id,r.status,s.status AS step_status,s.attempts AS step_attempts FROM public.automation_runs r JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id LEFT JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id AND s.node_id=$3::uuid WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.id=$4::uuid",
                  [tenantIds[0], created.workflow.id, actionId, outboxId],
                )
              ).rows[0];
              if (run?.step_status === "failed") break;
              await new Promise((resolve) => setTimeout(resolve, 20));
            }
          } finally {
            await faultWorker.stop();
          }
          assert.equal(
            run?.step_status,
            "failed",
            input.actionType + " fails once on a transient database error",
          );
          await input.verifyBefore();
          assert.equal(
            (
              await fixture.query<{ total: number }>(
                "SELECT COUNT(*)::int AS total FROM public.admin_audit_events WHERE target_tenant_id=$1::uuid AND entity_id::text=$2::text AND action=$3",
                [tenantIds[0], input.entityId, input.auditAction],
              )
            ).rows[0]?.total,
            auditBefore,
            input.actionType + " does not audit the rolled-back attempt",
          );
          await fixture.query(
            "UPDATE public.automation_runs SET status='failed',attempts=4,finished_at=now(),updated_at=now() WHERE tenant_id=$1::uuid AND id=$2::uuid",
            [tenantIds[0], run!.id],
          );
          const retryResponse = await request(
            port,
            tokens[0]!,
            "/auth/automation/runs/" + run!.id + "/retry",
            {
              method: "POST",
              body: JSON.stringify({ dealerId: tenantIds[0] }),
            },
          );
          assert.equal(
            retryResponse.status,
            200,
            input.actionType + " accepts retry after failure",
          );
          const recoveryWorker = new AutomationEngineWorker(apiPool, 20);
          await recoveryWorker.start();
          try {
            for (let attempt = 0; attempt < 100; attempt++) {
              run = (
                await fixture.query<{
                  id: string;
                  status: string;
                  step_status: string | null;
                  step_attempts: number;
                }>(
                  "SELECT r.id::text AS id,r.status,s.status AS step_status,s.attempts AS step_attempts FROM public.automation_runs r JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id LEFT JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id AND s.node_id=$3::uuid WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.id=$4::uuid",
                  [tenantIds[0], created.workflow.id, actionId, outboxId],
                )
              ).rows[0];
              if (run?.status === "succeeded" && (run.step_attempts ?? 0) >= 2) break;
              await new Promise((resolve) => setTimeout(resolve, 20));
            }
          } finally {
            await recoveryWorker.stop();
          }
          assert.equal(run?.status, "succeeded", input.actionType + " recovers on retry");
          assert.equal(run?.step_status, "succeeded");
          assert.ok((run?.step_attempts ?? 0) >= 2);
          await input.verifyAfter();
          assert.equal(
            (
              await fixture.query<{ total: number }>(
                "SELECT COUNT(*)::int AS total FROM public.admin_audit_events WHERE target_tenant_id=$1::uuid AND entity_id::text=$2::text AND action=$3",
                [tenantIds[0], input.entityId, input.auditAction],
              )
            ).rows[0]?.total,
            auditBefore + 1,
            input.actionType + " produces one audit after recovery",
          );
        } finally {
          await fixture.query("DROP TRIGGER IF EXISTS crm05f_retry_fault ON public." + input.table);
        }
      }

      try {
        await assertTransientActionRetry({
          name: "Transient contact tag retry",
          eventType: "contact.updated",
          entityType: "contact",
          entityId: contactId,
          payload: { changedFields: ["displayName"] },
          actionType: "contact.manage_tag",
          config: { action: "add", tag: "retry-transient" },
          table: "contacts",
          auditAction: "contact.tag_added_by_automation",
          verifyBefore: async () =>
            assert.deepEqual(
              (
                await fixture.query<{ tags: string[] }>(
                  "SELECT tags FROM public.contacts WHERE tenant_id=$1::uuid AND id=$2::uuid",
                  [tenantIds[0], contactId],
                )
              ).rows[0]?.tags,
              [],
            ),
          verifyAfter: async () =>
            assert.deepEqual(
              (
                await fixture.query<{ tags: string[] }>(
                  "SELECT tags FROM public.contacts WHERE tenant_id=$1::uuid AND id=$2::uuid",
                  [tenantIds[0], contactId],
                )
              ).rows[0]?.tags,
              ["retry-transient"],
            ),
        });
        await assertTransientActionRetry({
          name: "Transient contact field retry",
          eventType: "contact.updated",
          entityType: "contact",
          entityId: contactId,
          payload: { changedFields: ["preferredLanguage"] },
          actionType: "contact.update_field",
          config: { field: "displayName", value: "Recovered display name" },
          table: "contacts",
          auditAction: "contact.field_updated_by_automation",
          verifyBefore: async () =>
            assert.equal(
              (
                await fixture.query<{ display_name: string }>(
                  "SELECT display_name FROM public.contacts WHERE tenant_id=$1::uuid AND id=$2::uuid",
                  [tenantIds[0], contactId],
                )
              ).rows[0]?.display_name,
              "CRM-05 tag test updated",
            ),
          verifyAfter: async () =>
            assert.equal(
              (
                await fixture.query<{ display_name: string }>(
                  "SELECT display_name FROM public.contacts WHERE tenant_id=$1::uuid AND id=$2::uuid",
                  [tenantIds[0], contactId],
                )
              ).rows[0]?.display_name,
              "Recovered display name",
            ),
        });
        await assertTransientActionRetry({
          name: "Transient opportunity assignment retry",
          eventType: "opportunity.assigned",
          entityType: "opportunity",
          entityId: opportunityId,
          payload: { previousAssigneeId: null, assigneeId: userIds[0] },
          actionType: "opportunity.assign",
          config: { assignedUserId: null },
          table: "opportunities",
          auditAction: "opportunity.assigned_by_automation",
          verifyBefore: async () =>
            assert.equal(
              (
                await fixture.query<{ assigned_user_id: string | null }>(
                  "SELECT assigned_user_id::text FROM public.opportunities WHERE tenant_id=$1::uuid AND id=$2::uuid",
                  [tenantIds[0], opportunityId],
                )
              ).rows[0]?.assigned_user_id,
              userIds[0],
            ),
          verifyAfter: async () =>
            assert.equal(
              (
                await fixture.query<{ assigned_user_id: string | null }>(
                  "SELECT assigned_user_id::text FROM public.opportunities WHERE tenant_id=$1::uuid AND id=$2::uuid",
                  [tenantIds[0], opportunityId],
                )
              ).rows[0]?.assigned_user_id,
              null,
            ),
        });
        await assertTransientActionRetry({
          name: "Transient conversation assignment retry",
          eventType: "conversation.assigned",
          entityType: "conversation",
          entityId: conversationId,
          payload: { contactId, previousAssigneeId: null, assigneeId: userIds[0] },
          actionType: "conversation.assign",
          config: { assignedUserId: null },
          table: "conversations",
          auditAction: "conversation.assigned_by_automation",
          verifyBefore: async () =>
            assert.equal(
              (
                await fixture.query<{ assigned_user_id: string | null }>(
                  "SELECT assigned_user_id::text FROM public.conversations WHERE tenant_id=$1::uuid AND id=$2::uuid",
                  [tenantIds[0], conversationId],
                )
              ).rows[0]?.assigned_user_id,
              userIds[0],
            ),
          verifyAfter: async () =>
            assert.equal(
              (
                await fixture.query<{ assigned_user_id: string | null }>(
                  "SELECT assigned_user_id::text FROM public.conversations WHERE tenant_id=$1::uuid AND id=$2::uuid",
                  [tenantIds[0], conversationId],
                )
              ).rows[0]?.assigned_user_id,
              null,
            ),
        });
        await fixture.query(
          "UPDATE public.conversations SET read_at=now() WHERE tenant_id=$1::uuid AND id=$2::uuid",
          [tenantIds[0], conversationId],
        );
        await assertTransientActionRetry({
          name: "Transient conversation read-state retry",
          eventType: "conversation.assigned",
          entityType: "conversation",
          entityId: conversationId,
          payload: { contactId, previousAssigneeId: null, assigneeId: userIds[0] },
          actionType: "conversation.update_read_status",
          config: { isRead: false },
          table: "conversations",
          auditAction: "conversation.read_status_updated_by_automation",
          verifyBefore: async () =>
            assert.equal(
              (
                await fixture.query<{ is_read: boolean }>(
                  "SELECT read_at IS NOT NULL AS is_read FROM public.conversations WHERE tenant_id=$1::uuid AND id=$2::uuid",
                  [tenantIds[0], conversationId],
                )
              ).rows[0]?.is_read,
              true,
            ),
          verifyAfter: async () =>
            assert.equal(
              (
                await fixture.query<{ is_read: boolean }>(
                  "SELECT read_at IS NOT NULL AS is_read FROM public.conversations WHERE tenant_id=$1::uuid AND id=$2::uuid",
                  [tenantIds[0], conversationId],
                )
              ).rows[0]?.is_read,
              false,
            ),
        });
        await assertTransientActionRetry({
          name: "Transient appointment status retry",
          eventType: "appointment.status_changed",
          entityType: "appointment",
          entityId: appointmentId,
          payload: { previousStatus: "scheduled", status: "confirmed" },
          actionType: "appointment.update_status",
          config: { status: "no_show" },
          table: "appointments",
          auditAction: "appointment.status_updated_by_automation",
          verifyBefore: async () =>
            assert.equal(
              (
                await fixture.query<{ status: string }>(
                  "SELECT status FROM public.appointments WHERE tenant_id=$1::uuid AND id=$2::uuid",
                  [tenantIds[0], appointmentId],
                )
              ).rows[0]?.status,
              "confirmed",
            ),
          verifyAfter: async () =>
            assert.equal(
              (
                await fixture.query<{ status: string }>(
                  "SELECT status FROM public.appointments WHERE tenant_id=$1::uuid AND id=$2::uuid",
                  [tenantIds[0], appointmentId],
                )
              ).rows[0]?.status,
              "no_show",
            ),
        });
      } finally {
        await fixture.query("DROP TRIGGER IF EXISTS crm05f_retry_fault ON public.contacts");
        await fixture.query("DROP TRIGGER IF EXISTS crm05f_retry_fault ON public.opportunities");
        await fixture.query("DROP TRIGGER IF EXISTS crm05f_retry_fault ON public.conversations");
        await fixture.query("DROP TRIGGER IF EXISTS crm05f_retry_fault ON public.appointments");
        await fixture.query("DROP FUNCTION IF EXISTS public.crm05f_retry_fault()");
        await fixture.query("DROP SEQUENCE IF EXISTS public.crm05f_retry_fault_seq");
      }
      const taskTriggerId = randomUUID();
      const taskActionId = randomUUID();
      const taskEndId = randomUUID();
      const taskEventId = randomUUID();
      const taskDefinition = {
        schemaVersion: 1,
        name: "CRM-05-F crear tarea",
        nodes: [
          {
            id: taskTriggerId,
            type: "trigger.event",
            position: { x: 0, y: 0 },
            config: { eventType: "contact.created" },
          },
          {
            id: taskActionId,
            type: "task.create",
            position: { x: 300, y: 0 },
            config: {
              title: "Llamar para seguimiento",
              description: "Confirmar recepción",
              assignedUserId: userIds[0],
              dueInHours: 48,
            },
          },
          {
            id: taskEndId,
            type: "flow.end",
            position: { x: 600, y: 0 },
            config: { outcome: "complete" },
          },
        ],
        edges: [
          {
            id: randomUUID(),
            source: taskTriggerId,
            sourcePort: "next",
            target: taskActionId,
            targetPort: "in",
          },
          {
            id: randomUUID(),
            source: taskActionId,
            sourcePort: "next",
            target: taskEndId,
            targetPort: "in",
          },
        ],
      };
      const foreignAssigneeTaskDefinition = {
        ...taskDefinition,
        nodes: taskDefinition.nodes.map((node) =>
          node.id === taskActionId
            ? { ...node, config: { ...node.config, assignedUserId: userIds[1] } }
            : node,
        ),
      };
      const saveForeignAssigneeTask = await request(
        port,
        tokens[0]!,
        "/auth/automation/workflows/" + created.workflow.id + "/draft?dealerId=" + tenantIds[0],
        {
          method: "PUT",
          body: JSON.stringify({
            dealerId: tenantIds[0],
            name: foreignAssigneeTaskDefinition.name,
            definition: foreignAssigneeTaskDefinition,
            expectedRevision: workflowRevision,
          }),
        },
      );
      assert.equal(
        saveForeignAssigneeTask.status,
        200,
        "task draft is saved before member validation",
      );
      workflowRevision += 1;
      const publishForeignAssigneeTask = await request(
        port,
        tokens[0]!,
        "/auth/automation/workflows/" + created.workflow.id + "/publish",
        {
          method: "POST",
          body: JSON.stringify({ dealerId: tenantIds[0], expectedRevision: workflowRevision }),
        },
      );
      assert.equal(
        publishForeignAssigneeTask.status,
        400,
        "task.create cannot assign a user from another dealer",
      );
      const saveTaskDraft = await request(
        port,
        tokens[0]!,
        "/auth/automation/workflows/" + created.workflow.id + "/draft?dealerId=" + tenantIds[0],
        {
          method: "PUT",
          body: JSON.stringify({
            dealerId: tenantIds[0],
            name: taskDefinition.name,
            definition: taskDefinition,
            expectedRevision: workflowRevision,
          }),
        },
      );
      assert.equal(saveTaskDraft.status, 200, "task.create draft validates and saves");
      workflowRevision += 1;
      const publishTask = await request(
        port,
        tokens[0]!,
        "/auth/automation/workflows/" + created.workflow.id + "/publish",
        {
          method: "POST",
          body: JSON.stringify({ dealerId: tenantIds[0], expectedRevision: workflowRevision }),
        },
      );
      assert.equal(
        publishTask.status,
        200,
        "task.create is a publishable CRM action after valid dealer assignment",
      );
      await fixture.query("BEGIN");
      await fixture.query("SET LOCAL ROLE bdc");
      await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantIds[0]]);
      await fixture.query(
        "INSERT INTO public.automation_event_outbox (id,tenant_id,event_type,origin,actor_type,actor_id,entity_type,entity_id,payload) VALUES ($1::uuid,$2::uuid,'contact.created','crm','user','crm05f-task-e2e','contact',$3::uuid,'{\"source\":\"manual\"}'::jsonb)",
        [taskEventId, tenantIds[0], contactId],
      );
      await fixture.query("COMMIT");
      const taskWorker = new AutomationEngineWorker(apiPool, 20);
      await taskWorker.start();
      let taskRun:
        | { id: string; status: string; step_status: string | null; task_id: string | null }
        | undefined;
      try {
        for (let attempt = 0; attempt < 100; attempt++) {
          taskRun = (
            await fixture.query<{
              id: string;
              status: string;
              step_status: string | null;
              task_id: string | null;
            }>(
              "SELECT r.id::text AS id,r.status,s.status AS step_status,s.output_snapshot->>'taskId' AS task_id FROM public.automation_runs r JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id LEFT JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id AND s.node_id=$3::uuid WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.id=$4::uuid",
              [tenantIds[0], created.workflow.id, taskActionId, taskEventId],
            )
          ).rows[0];
          if (taskRun?.status === "succeeded") break;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      } finally {
        await taskWorker.stop();
      }
      assert.equal(taskRun?.status, "succeeded", "task.create completes its automation run");
      assert.equal(taskRun?.step_status, "succeeded");
      assert.ok(taskRun?.task_id);
      const taskRow = await fixture.query<{
        tenant_id: string;
        contact_id: string;
        title: string;
        description: string;
        status: string;
        assigned_user_id: string;
        due_at: Date;
      }>(
        "SELECT tenant_id::text,contact_id::text,title,description,status,assigned_user_id::text,due_at FROM public.crm_tasks WHERE tenant_id=$1::uuid AND id=$2::uuid",
        [tenantIds[0], taskRun!.task_id],
      );
      assert.deepEqual(
        {
          ...taskRow.rows[0],
          tenant_id: undefined,
          contact_id: undefined,
          assigned_user_id: undefined,
          due_at: undefined,
        },
        {
          title: "Llamar para seguimiento",
          description: "Confirmar recepción",
          status: "open",
          tenant_id: undefined,
          contact_id: undefined,
          assigned_user_id: undefined,
          due_at: undefined,
        },
      );
      assert.equal(taskRow.rows[0]?.tenant_id, tenantIds[0]);
      assert.equal(taskRow.rows[0]?.contact_id, contactId);
      assert.equal(taskRow.rows[0]?.assigned_user_id, userIds[0]);
      assert.ok(
        taskRow.rows[0]?.due_at &&
          taskRow.rows[0].due_at.getTime() > Date.now() + 47 * 60 * 60 * 1000,
      );
      const taskList = await request(
        port,
        tokens[0]!,
        "/auth/tasks?dealerId=" + tenantIds[0] + "&status=open",
      );
      assert.equal(taskList.status, 200);
      const listedTasks = (await taskList.json()) as {
        tasks: Array<{ id: string; title: string }>;
      };
      assert.ok(
        listedTasks.tasks.some(
          (item) => item.id === taskRun!.task_id && item.title === "Llamar para seguimiento",
        ),
      );
      const taskCompleted = await request(
        port,
        tokens[0]!,
        "/auth/tasks/" + taskRun!.task_id + "?dealerId=" + tenantIds[0],
        { method: "PATCH", body: JSON.stringify({ status: "completed" }) },
      );
      assert.equal(taskCompleted.status, 200, "task status can be updated from the CRM");
      assert.equal(
        ((await taskCompleted.json()) as { task: { status: string } }).task.status,
        "completed",
      );
      const taskAudit = await fixture.query<{ total: number }>(
        "SELECT COUNT(*)::int AS total FROM public.admin_audit_events WHERE target_tenant_id=$1::uuid AND entity_id::text=$2::text AND category='tasks'",
        [tenantIds[0], taskRun!.task_id],
      );
      assert.equal(taskAudit.rows[0]?.total, 2, "task creation and completion are audited");

      const notificationWorkflow = await request(port, tokens[0]!, "/auth/automation/workflows", {
        method: "POST",
        body: JSON.stringify({ dealerId: tenantIds[0], name: "CRM-05-H internal notification" }),
      });
      assert.equal(notificationWorkflow.status, 201);
      const notificationWorkflowId = (
        (await notificationWorkflow.json()) as { workflow: { id: string } }
      ).workflow.id;
      const notificationTriggerId = randomUUID();
      const notificationActionId = randomUUID();
      const notificationEndId = randomUUID();
      const notificationEventId = randomUUID();
      const notificationDefinition = {
        schemaVersion: 1,
        name: "CRM-05-H internal notification",
        nodes: [
          {
            id: notificationTriggerId,
            type: "trigger.event",
            position: { x: 0, y: 0 },
            config: { eventType: "contact.created" },
          },
          {
            id: notificationActionId,
            type: "notification.create",
            position: { x: 300, y: 0 },
            config: {
              recipientUserId: userIds[0],
              title: "Lead requiere seguimiento",
              body: "Revisa la consulta recién recibida.",
            },
          },
          {
            id: notificationEndId,
            type: "flow.end",
            position: { x: 600, y: 0 },
            config: { outcome: "complete" },
          },
        ],
        edges: [
          {
            id: randomUUID(),
            source: notificationTriggerId,
            sourcePort: "next",
            target: notificationActionId,
            targetPort: "in",
          },
          {
            id: randomUUID(),
            source: notificationActionId,
            sourcePort: "next",
            target: notificationEndId,
            targetPort: "in",
          },
        ],
      };
      const foreignRecipientDefinition = {
        ...notificationDefinition,
        nodes: notificationDefinition.nodes.map((node) =>
          node.id === notificationActionId
            ? { ...node, config: { ...node.config, recipientUserId: userIds[1] } }
            : node,
        ),
      };
      const saveForeignRecipientDraft = await request(
        port,
        tokens[0]!,
        "/auth/automation/workflows/" + notificationWorkflowId + "/draft?dealerId=" + tenantIds[0],
        {
          method: "PUT",
          body: JSON.stringify({
            dealerId: tenantIds[0],
            name: foreignRecipientDefinition.name,
            definition: foreignRecipientDefinition,
            expectedRevision: 1,
          }),
        },
      );
      assert.equal(
        saveForeignRecipientDraft.status,
        200,
        "a draft can be edited before publish-time membership validation",
      );
      const publishForeignRecipient = await request(
        port,
        tokens[0]!,
        "/auth/automation/workflows/" + notificationWorkflowId + "/publish",
        { method: "POST", body: JSON.stringify({ dealerId: tenantIds[0], expectedRevision: 2 }) },
      );
      assert.equal(
        publishForeignRecipient.status,
        400,
        "notification.create cannot target a user from another dealer",
      );
      const saveNotificationDraft = await request(
        port,
        tokens[0]!,
        "/auth/automation/workflows/" + notificationWorkflowId + "/draft?dealerId=" + tenantIds[0],
        {
          method: "PUT",
          body: JSON.stringify({
            dealerId: tenantIds[0],
            name: notificationDefinition.name,
            definition: notificationDefinition,
            expectedRevision: 2,
          }),
        },
      );
      assert.equal(
        saveNotificationDraft.status,
        200,
        "notification.create draft validates and saves",
      );
      const publishNotification = await request(
        port,
        tokens[0]!,
        "/auth/automation/workflows/" + notificationWorkflowId + "/publish",
        { method: "POST", body: JSON.stringify({ dealerId: tenantIds[0], expectedRevision: 3 }) },
      );
      assert.equal(publishNotification.status, 200, "notification.create is publishable");
      await fixture.query("BEGIN");
      await fixture.query("SET LOCAL ROLE bdc");
      await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantIds[0]]);
      await fixture.query(
        "INSERT INTO public.automation_event_outbox (id,tenant_id,event_type,origin,actor_type,actor_id,entity_type,entity_id,payload) VALUES ($1::uuid,$2::uuid,'contact.created','crm','user','crm05h-notification-e2e','contact',$3::uuid,'{\"source\":\"manual\"}'::jsonb)",
        [notificationEventId, tenantIds[0], contactId],
      );
      await fixture.query("COMMIT");
      const notificationWorker = new AutomationEngineWorker(apiPool, 20);
      await notificationWorker.start();
      let notificationRun:
        | { id: string; status: string; step_status: string | null; notification_id: string | null }
        | undefined;
      try {
        for (let attempt = 0; attempt < 100; attempt++) {
          notificationRun = (
            await fixture.query<{
              id: string;
              status: string;
              step_status: string | null;
              notification_id: string | null;
            }>(
              "SELECT r.id::text AS id,r.status,s.status AS step_status,s.output_snapshot->>'notificationId' AS notification_id FROM public.automation_runs r JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id LEFT JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id AND s.node_id=$3::uuid WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.id=$4::uuid",
              [tenantIds[0], notificationWorkflowId, notificationActionId, notificationEventId],
            )
          ).rows[0];
          if (notificationRun?.status === "succeeded") break;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      } finally {
        await notificationWorker.stop();
      }
      assert.equal(notificationRun?.status, "succeeded");
      assert.equal(notificationRun?.step_status, "succeeded");
      assert.ok(notificationRun?.notification_id);
      const notificationRow = await fixture.query<{
        tenant_id: string;
        recipient_user_id: string;
        title: string;
        body: string;
        reference: string;
      }>(
        "SELECT tenant_id::text,recipient_user_id::text,title,body,automation_reference_id AS reference FROM public.crm_notifications WHERE tenant_id=$1::uuid AND id=$2::uuid",
        [tenantIds[0], notificationRun!.notification_id],
      );
      assert.deepEqual(notificationRow.rows[0], {
        tenant_id: tenantIds[0],
        recipient_user_id: userIds[0],
        title: "Lead requiere seguimiento",
        body: "Revisa la consulta recién recibida.",
        reference: "automation:" + notificationRun!.id + ":" + notificationActionId,
      });
      const notificationList = await request(port, advisorToken, "/auth/notifications");
      assert.equal(notificationList.status, 200);
      const listedNotifications = (await notificationList.json()) as {
        notifications: Array<{
          id: string;
          dealerId: string;
          title: string;
          readAt: string | null;
        }>;
      };
      assert.ok(
        listedNotifications.notifications.some(
          (item) =>
            item.id === notificationRun!.notification_id &&
            item.dealerId === tenantIds[0] &&
            item.title === "Lead requiere seguimiento" &&
            !item.readAt,
        ),
      );
      const foreignNotificationList = await request(port, tokens[1]!, "/auth/notifications");
      assert.equal(foreignNotificationList.status, 200);
      assert.deepEqual(
        ((await foreignNotificationList.json()) as { notifications: Array<{ id: string }> })
          .notifications,
        [],
      );
      const markNotificationRead = await request(
        port,
        advisorToken,
        "/auth/notifications/" +
          notificationRun!.notification_id +
          "/read?dealerId=" +
          tenantIds[0],
        { method: "PATCH" },
      );
      assert.equal(markNotificationRead.status, 200);
      assert.ok(
        ((await markNotificationRead.json()) as { notification: { readAt: string | null } })
          .notification.readAt,
      );
      const crossDealerNotificationRead = await request(
        port,
        tokens[1]!,
        "/auth/notifications/" +
          notificationRun!.notification_id +
          "/read?dealerId=" +
          tenantIds[0],
        { method: "PATCH" },
      );
      assert.equal(crossDealerNotificationRead.status, 403);
      const deliveryContactId = randomUUID();
      const deliveryConversationId = randomUUID();
      const deliveryWorkflow = await request(port, tokens[0]!, "/auth/automation/workflows", {
        method: "POST",
        body: JSON.stringify({ dealerId: tenantIds[0], name: "CRM-05-H delivery message" }),
      });
      assert.equal(deliveryWorkflow.status, 201);
      const deliveryWorkflowId = ((await deliveryWorkflow.json()) as { workflow: { id: string } })
        .workflow.id;
      const deliveryTriggerId = randomUUID();
      const deliveryActionId = randomUUID();
      const deliveryEndId = randomUUID();
      let deliveryEventId = "";
      const deliveryMessageId = randomUUID();
      const deliveryDefinition = {
        schemaVersion: 1,
        name: "CRM-05-H delivery message",
        nodes: [
          {
            id: deliveryTriggerId,
            type: "trigger.event",
            position: { x: 0, y: 0 },
            config: { eventType: "message.received" },
          },
          {
            id: deliveryActionId,
            type: "message.send",
            position: { x: 300, y: 0 },
            config: { body: "Gracias por escribirnos." },
          },
          {
            id: deliveryEndId,
            type: "flow.end",
            position: { x: 600, y: 0 },
            config: { outcome: "complete" },
          },
        ],
        edges: [
          {
            id: randomUUID(),
            source: deliveryTriggerId,
            sourcePort: "next",
            target: deliveryActionId,
            targetPort: "in",
          },
          {
            id: randomUUID(),
            source: deliveryActionId,
            sourcePort: "next",
            target: deliveryEndId,
            targetPort: "in",
          },
        ],
      };
      const saveDelivery = await request(
        port,
        tokens[0]!,
        "/auth/automation/workflows/" + deliveryWorkflowId + "/draft?dealerId=" + tenantIds[0],
        {
          method: "PUT",
          body: JSON.stringify({
            dealerId: tenantIds[0],
            name: deliveryDefinition.name,
            definition: deliveryDefinition,
            expectedRevision: 1,
          }),
        },
      );
      assert.equal(
        saveDelivery.status,
        200,
        "message.send validates only on inbound-message trigger",
      );
      const publishDelivery = await request(
        port,
        tokens[0]!,
        "/auth/automation/workflows/" + deliveryWorkflowId + "/publish",
        { method: "POST", body: JSON.stringify({ dealerId: tenantIds[0], expectedRevision: 2 }) },
      );
      assert.equal(publishDelivery.status, 200, "delivery message action is publishable");
      await fixture.query("BEGIN");
      await fixture.query("SET LOCAL ROLE bdc");
      await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantIds[0]]);
      await fixture.query(
        "INSERT INTO public.contacts (id,tenant_id,provider_contact_id,display_name,preferred_language,consent_state) VALUES ($1::uuid,$2::uuid,$3,$4,'es','granted')",
        [deliveryContactId, tenantIds[0], `psid-${deliveryContactId}`, "CRM05H Delivery Contact"],
      );
      await fixture.query(
        "INSERT INTO public.conversations (id,tenant_id,contact_id,provider_conversation_id,channel,state) VALUES ($1::uuid,$2::uuid,$3::uuid,$4,'messenger','open')",
        [
          deliveryConversationId,
          tenantIds[0],
          deliveryContactId,
          `crm05h:${deliveryConversationId}`,
        ],
      );
      await fixture.query(
        "INSERT INTO public.messages (id,tenant_id,conversation_id,direction,sender_type,content) VALUES ($1::uuid,$2::uuid,$3::uuid,'inbound','client','Quiero conocer más')",
        [deliveryMessageId, tenantIds[0], deliveryConversationId],
      );
      deliveryEventId =
        (
          await fixture.query<{ id: string }>(
            "SELECT id::text AS id FROM public.automation_event_outbox WHERE tenant_id=$1::uuid AND entity_id=$2::uuid AND event_type='message.received' ORDER BY created_at,id LIMIT 1",
            [tenantIds[0], deliveryMessageId],
          )
        ).rows[0]?.id ?? "";
      assert.ok(deliveryEventId, "the inbound message trigger created a durable event");
      await fixture.query("COMMIT");
      let deliveryRun:
        | {
            id: string;
            status: string;
            step_status: string | null;
            delivery_id: string | null;
            step_output: unknown;
            last_error: string | null;
          }
        | undefined;
      const readDeliveryRun = async () =>
        (
          await fixture.query<{
            id: string;
            status: string;
            step_status: string | null;
            delivery_id: string | null;
            step_output: unknown;
            last_error: string | null;
          }>(
            "SELECT r.id::text AS id,r.status,r.last_error,s.status AS step_status,s.output_snapshot->>'deliveryId' AS delivery_id,s.output_snapshot AS step_output FROM public.automation_runs r JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id LEFT JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id AND s.node_id=$3::uuid WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.id=$4::uuid",
            [tenantIds[0], deliveryWorkflowId, deliveryActionId, deliveryEventId],
          )
        ).rows[0];
      const deliveryWorker = new AutomationEngineWorker(apiPool, 20, undefined, true);
      await deliveryWorker.start();
      try {
        for (let attempt = 0; attempt < 150; attempt++) {
          deliveryRun = await readDeliveryRun();
          if (deliveryRun?.status === "succeeded") break;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      } finally {
        await deliveryWorker.stop();
      }
      assert.equal(deliveryRun?.status, "succeeded");
      assert.equal(deliveryRun?.step_status, "succeeded");
      assert.ok(deliveryRun?.delivery_id, JSON.stringify(deliveryRun));
      assert.deepEqual(deliveryRun?.step_output, {
        status: "pending",
        deliveryId: deliveryRun!.delivery_id,
        channel: "messenger",
        created: true,
      });
      const deliveryRows = await fixture.query<{
        count: number;
        tenant_id: string;
        body: string;
        source_message_id: string | null;
      }>(
        "SELECT COUNT(*)::int AS count,MIN(tenant_id::text) AS tenant_id,MIN(body) AS body,MIN(source_message_id::text) AS source_message_id FROM public.automation_message_deliveries WHERE tenant_id=$1::uuid AND reference_key=$2",
        [tenantIds[0], "automation:" + deliveryRun!.id + ":" + deliveryActionId],
      );
      assert.deepEqual(
        deliveryRows.rows[0],
        {
          count: 1,
          tenant_id: tenantIds[0],
          body: "Gracias por escribirnos.",
          source_message_id: deliveryMessageId,
        },
        "outbound delivery is persisted once with its triggering message",
      );
      const localProvider = new LocalAutomationMessageOutboxProvider();
      let deliveryProviderCalls = 0;
      const transientProvider: OutboundMessageProviderPort = {
        send: async (input) => {
          deliveryProviderCalls++;
          if (deliveryProviderCalls === 1)
            throw new RetryableOutboundMessageError("El outbox local necesita otro intento.", 1);
          return localProvider.send(input);
        },
      };
      const dispatcher = new AutomationMessageDeliveryWorker(apiPool, transientProvider, 20);
      await dispatcher.start();
      try {
        for (let attempt = 0; attempt < 900; attempt++) {
          const result = await fixture.query<{
            status: string;
            provider_message_id: string | null;
          }>(
            "SELECT status,provider_message_id FROM public.automation_message_deliveries WHERE tenant_id=$1::uuid AND id=$2::uuid",
            [tenantIds[0], deliveryRun!.delivery_id],
          );
          if (result.rows[0]?.status === "sent") break;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      } finally {
        await dispatcher.stop();
      }
      const sentDelivery = await fixture.query<{
        status: string;
        provider_message_id: string | null;
        provider_status: string | null;
      }>(
        "SELECT status,provider_message_id,provider_status FROM public.automation_message_deliveries WHERE tenant_id=$1::uuid AND id=$2::uuid",
        [tenantIds[0], deliveryRun!.delivery_id],
      );
      assert.equal(sentDelivery.rows[0]?.status, "sent");
      assert.match(
        sentDelivery.rows[0]?.provider_message_id ?? "",
        /^local-outbox:[0-9a-f-]{36}$/i,
      );
      assert.equal(sentDelivery.rows[0]?.provider_status, "local_recorded");
      assert.equal(
        deliveryProviderCalls,
        2,
        "a transient local error retries after its requested delay",
      );

      // Exercise the real per-dealer Meta adapter, while an allowlisted localhost
      // fetch guard makes external provider traffic impossible in this test.
      const metaTokenA = `local-fake-meta-token-a-${randomUUID()}`;
      const metaTokenB = `local-fake-meta-token-b-${randomUUID()}`;
      const pageIdA = `local-page-a-${randomUUID()}`;
      const pageIdB = `local-page-b-${randomUUID()}`;
      const metaConnections = new PostgresMetaMessagingConnectionRepository(
        apiPool,
        webhookCryptor,
      );
      await metaConnections.save({
        tenantId: tenantIds[0]!,
        facebookPageId: pageIdA,
        pageAccessToken: metaTokenA,
        grantedScopes: ["pages_messaging"],
      });
      await metaConnections.save({
        tenantId: tenantIds[1]!,
        facebookPageId: pageIdB,
        pageAccessToken: metaTokenB,
        grantedScopes: ["pages_messaging"],
      });
      const rawMetaCredentials = await fixture.query<{
        tenant_id: string;
        encrypted_page_access_token: string;
      }>(
        "SELECT tenant_id::text AS tenant_id,encrypted_page_access_token FROM public.meta_messaging_connections WHERE tenant_id=ANY($1::uuid[]) ORDER BY tenant_id",
        [tenantIds],
      );
      assert.equal(rawMetaCredentials.rows.length, 2);
      assert.ok(
        rawMetaCredentials.rows.every(
          (row) =>
            !row.encrypted_page_access_token.includes(metaTokenA) &&
            !row.encrypted_page_access_token.includes(metaTokenB),
        ),
        "provider tokens are ciphertext at rest",
      );
      const connectionA = await metaConnections.getForTenant(tenantIds[0]!);
      const connectionB = await metaConnections.getForTenant(tenantIds[1]!);
      assert.deepEqual(
        [connectionA?.healthState, connectionA?.pageId, connectionA?.pageAccessToken],
        ["healthy", pageIdA, metaTokenA],
      );
      assert.deepEqual(
        [connectionB?.healthState, connectionB?.pageId, connectionB?.pageAccessToken],
        ["healthy", pageIdB, metaTokenB],
      );
      await metaConnections.updateHealthState(tenantIds[0]!, "revoked");
      let blockedMetaCalls = 0;
      const connectionGuard = new MetaOutboundMessageProvider(metaConnections, {
        sendText: async () => {
          blockedMetaCalls++;
          return { messageId: "unexpected-send" };
        },
      } as never);
      await assert.rejects(
        connectionGuard.send({
          tenantId: tenantIds[0]!,
          contactId: "synthetic-psid",
          content: "No enviar",
          channel: "FB",
        } as never),
        /connection is revoked/,
      );
      assert.equal(blockedMetaCalls, 0, "revoked credentials are blocked before provider access");
      assert.equal((await metaConnections.getForTenant(tenantIds[0]!))?.healthState, "revoked");
      await metaConnections.save({
        tenantId: tenantIds[0]!,
        facebookPageId: pageIdA,
        pageAccessToken: metaTokenA,
        grantedScopes: ["pages_messaging"],
      });
      assert.equal(
        (await metaConnections.getForTenant(tenantIds[0]!))?.healthState,
        "healthy",
        "successful reconnection restores the healthy state",
      );

      const simulatedMetaRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
      const metaServer = (metaSimulator = createServer(async (incoming, response) => {
        const chunks: Buffer[] = [];
        for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
        simulatedMetaRequests.push({
          url: incoming.url ?? "",
          body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>,
        });
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ message_id: "local-meta-simulator-message-1" }));
      }));
      metaServer.listen(0, "127.0.0.1");
      await once(metaServer, "listening");
      const metaAddress = metaServer.address();
      assert.ok(metaAddress && typeof metaAddress !== "string");
      const localhostOnlyFetch: typeof fetch = (input, init) => {
        const url =
          input instanceof URL ? input : new URL(typeof input === "string" ? input : input.url);
        if (
          url.protocol !== "http:" ||
          url.hostname !== "127.0.0.1" ||
          url.port !== String(metaAddress.port)
        ) {
          throw new Error("CRM-05-H E2E blocked a non-local Meta request");
        }
        return fetch(input, init);
      };
      const metaProvider = new MetaOutboundMessageProvider(
        metaConnections,
        new MetaGraphApiClient(`http://127.0.0.1:${metaAddress.port}`, "v27.0", localhostOnlyFetch),
      );
      const metaContactId = randomUUID();
      const metaConversationId = randomUUID();
      const metaMessageId = randomUUID();
      await fixture.query("BEGIN");
      await fixture.query("SET LOCAL ROLE bdc");
      await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantIds[0]]);
      await fixture.query(
        "INSERT INTO public.contacts (id,tenant_id,provider_contact_id,display_name,preferred_language,consent_state) VALUES ($1::uuid,$2::uuid,$3,$4,'es','granted')",
        [metaContactId, tenantIds[0], `local-psid-${metaContactId}`, "CRM05H Local Meta Contact"],
      );
      await fixture.query(
        "INSERT INTO public.conversations (id,tenant_id,contact_id,provider_conversation_id,channel,state) VALUES ($1::uuid,$2::uuid,$3::uuid,$4,'messenger','open')",
        [
          metaConversationId,
          tenantIds[0],
          metaContactId,
          `crm05h-local-meta:${metaConversationId}`,
        ],
      );
      await fixture.query(
        "INSERT INTO public.messages (id,tenant_id,conversation_id,direction,sender_type,content) VALUES ($1::uuid,$2::uuid,$3::uuid,'inbound','client','Mensaje local de prueba')",
        [metaMessageId, tenantIds[0], metaConversationId],
      );
      const metaEventId = (
        await fixture.query<{ id: string }>(
          "SELECT id::text AS id FROM public.automation_event_outbox WHERE tenant_id=$1::uuid AND entity_id=$2::uuid AND event_type='message.received' ORDER BY created_at DESC,id DESC LIMIT 1",
          [tenantIds[0], metaMessageId],
        )
      ).rows[0]?.id;
      assert.ok(metaEventId, "the synthetic inbound message creates a workflow event");
      await fixture.query("COMMIT");
      const metaEngine = new AutomationEngineWorker(apiPool, 20, undefined, true);
      await metaEngine.start();
      try {
        for (let attempt = 0; attempt < 150; attempt++) {
          const run = await fixture.query<{ delivery_id: string | null }>(
            "SELECT s.output_snapshot->>'deliveryId' AS delivery_id FROM public.automation_runs r JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id AND s.node_id=$3::uuid WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND r.event_id=$4::uuid AND r.status='succeeded'",
            [tenantIds[0], deliveryWorkflowId, deliveryActionId, metaEventId],
          );
          if (run.rows[0]?.delivery_id) break;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      } finally {
        await metaEngine.stop();
      }
      const metaRun = await fixture.query<{ delivery_id: string | null }>(
        "SELECT s.output_snapshot->>'deliveryId' AS delivery_id FROM public.automation_runs r JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id AND s.node_id=$3::uuid WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND r.event_id=$4::uuid AND r.status='succeeded'",
        [tenantIds[0], deliveryWorkflowId, deliveryActionId, metaEventId],
      );
      const metaDeliveryId = metaRun.rows[0]?.delivery_id;
      assert.ok(metaDeliveryId, "published workflow creates a durable outbound delivery");
      const metaDispatcher = new AutomationMessageDeliveryWorker(apiPool, metaProvider, 20);
      await metaDispatcher.start();
      try {
        for (let attempt = 0; attempt < 900; attempt++) {
          const result = await fixture.query<{ status: string }>(
            "SELECT status FROM public.automation_message_deliveries WHERE tenant_id=$1::uuid AND id=$2::uuid",
            [tenantIds[0], metaDeliveryId],
          );
          if (result.rows[0]?.status === "sent") break;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      } finally {
        await metaDispatcher.stop();
        metaServer.closeAllConnections();
        await new Promise<void>((resolve, reject) =>
          metaServer.close((error) => (error ? reject(error) : resolve())),
        );
        metaSimulator = undefined;
      }
      const metaSent = await fixture.query<{
        status: string;
        provider_message_id: string | null;
        provider_status: string | null;
      }>(
        "SELECT status,provider_message_id,provider_status FROM public.automation_message_deliveries WHERE tenant_id=$1::uuid AND id=$2::uuid",
        [tenantIds[0], metaDeliveryId],
      );
      assert.deepEqual(metaSent.rows[0], {
        status: "sent",
        provider_message_id: "local-meta-simulator-message-1",
        provider_status: "sent",
      });
      assert.equal(
        simulatedMetaRequests.length,
        1,
        "the Meta adapter sent exactly one request to the local simulator",
      );
      assert.match(
        simulatedMetaRequests[0]!.url,
        new RegExp(`^/v27\\.0/${pageIdA}/messages\\?access_token=${metaTokenA}$`),
      );
      assert.deepEqual(simulatedMetaRequests[0]!.body, {
        recipient: { id: `local-psid-${metaContactId}` },
        messaging_type: "RESPONSE",
        message: { text: "Gracias por escribirnos." },
      });

      const deliveryHistoryResponse = await request(
        port,
        tokens[0]!,
        `/auth/automation/workflows/${deliveryWorkflowId}/runs?dealerId=${tenantIds[0]}`,
      );
      assert.equal(deliveryHistoryResponse.status, 200);
      const deliveryHistoryBody = (await deliveryHistoryResponse.json()) as {
        runs: Array<{
          id: string;
          steps: Array<{
            nodeId: string;
            status: string;
            delivery?: {
              id: string;
              status: string;
              channel: string;
              attempts: number;
              providerStatus: string | null;
              providerStatusAt: string | null;
              lastError: string | null;
              updatedAt: string;
              canResolveLocally: boolean;
            } | null;
          }>;
        }>;
      };
      const deliveryStep = deliveryHistoryBody.runs
        .find((run) => run.id === deliveryRun!.id)
        ?.steps.find((step) => step.nodeId === deliveryActionId);
      assert.equal(deliveryStep?.status, "succeeded");
      assert.deepEqual(
        {
          id: deliveryStep?.delivery?.id,
          status: deliveryStep?.delivery?.status,
          channel: deliveryStep?.delivery?.channel,
          attempts: deliveryStep?.delivery?.attempts,
          providerStatus: deliveryStep?.delivery?.providerStatus,
          lastError: deliveryStep?.delivery?.lastError,
          canResolveLocally: deliveryStep?.delivery?.canResolveLocally,
        },
        {
          id: deliveryRun!.delivery_id,
          status: "sent",
          channel: "messenger",
          attempts: 2,
          providerStatus: "local_recorded",
          lastError: null,
          canResolveLocally: true,
        },
      );
      assert.equal(typeof deliveryStep?.delivery?.updatedAt, "string");
      assert.ok(deliveryStep?.delivery?.providerStatusAt);
      await fixture.query(
        "UPDATE public.automation_message_deliveries SET status='uncertain',attempts=3,provider_status=NULL,provider_status_at=NULL,last_error='Confirmación pendiente',updated_at=now() WHERE tenant_id=$1::uuid AND id=$2::uuid",
        [tenantIds[0], deliveryRun!.delivery_id],
      );
      const crossDealerRetry = await request(
        port,
        tokens[1]!,
        `/auth/automation/deliveries/${deliveryRun!.delivery_id}/retry`,
        { method: "POST", body: JSON.stringify({ dealerId: tenantIds[0] }) },
      );
      assert.equal(crossDealerRetry.status, 403);
      const retryDeliveryResponse = await request(
        port,
        tokens[0]!,
        `/auth/automation/deliveries/${deliveryRun!.delivery_id}/retry`,
        { method: "POST", body: JSON.stringify({ dealerId: tenantIds[0] }) },
      );
      assert.equal(retryDeliveryResponse.status, 202);
      assert.deepEqual(await retryDeliveryResponse.json(), {
        delivery: { id: deliveryRun!.delivery_id, status: "pending", attempts: 3 },
      });
      const retryDispatcher = new AutomationMessageDeliveryWorker(apiPool, localProvider, 20);
      await retryDispatcher.start();
      try {
        for (let attempt = 0; attempt < 100; attempt++) {
          const result = await fixture.query<{ status: string; attempts: number }>(
            "SELECT status,attempts FROM public.automation_message_deliveries WHERE tenant_id=$1::uuid AND id=$2::uuid",
            [tenantIds[0], deliveryRun!.delivery_id],
          );
          if (result.rows[0]?.status === "sent" && result.rows[0]?.attempts === 4) break;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      } finally {
        await retryDispatcher.stop();
      }
      const retryCompleted = await fixture.query<{ status: string; attempts: number }>(
        "SELECT status,attempts FROM public.automation_message_deliveries WHERE tenant_id=$1::uuid AND id=$2::uuid",
        [tenantIds[0], deliveryRun!.delivery_id],
      );
      assert.deepEqual(retryCompleted.rows[0], { status: "sent", attempts: 4 });
      await fixture.query(
        "UPDATE public.automation_message_deliveries SET status='uncertain',last_error='Confirmación pendiente',updated_at=now() WHERE tenant_id=$1::uuid AND id=$2::uuid",
        [tenantIds[0], deliveryRun!.delivery_id],
      );
      const callsBeforeResolve = deliveryProviderCalls;
      const resolveDeliveryResponse = await request(
        port,
        tokens[0]!,
        `/auth/automation/deliveries/${deliveryRun!.delivery_id}/resolve`,
        {
          method: "POST",
          body: JSON.stringify({ dealerId: tenantIds[0], resolution: "close_failed" }),
        },
      );
      assert.equal(resolveDeliveryResponse.status, 200);
      const resolvedDelivery = (await resolveDeliveryResponse.json()) as {
        delivery: { status: string; providerStatus: string; lastError: string };
      };
      assert.equal(resolvedDelivery.delivery.status, "failed");
      assert.equal(resolvedDelivery.delivery.providerStatus, "local_closed_unconfirmed");
      assert.match(resolvedDelivery.delivery.lastError, /Cerrada manualmente/);
      assert.equal(
        deliveryProviderCalls,
        callsBeforeResolve,
        "closing an uncertain delivery does not dispatch it",
      );
      await fixture.query(
        "UPDATE public.automation_message_deliveries SET attempts=5 WHERE tenant_id=$1::uuid AND id=$2::uuid",
        [tenantIds[0], deliveryRun!.delivery_id],
      );
      const maxRetry = await request(
        port,
        tokens[0]!,
        `/auth/automation/deliveries/${deliveryRun!.delivery_id}/retry`,
        { method: "POST", body: JSON.stringify({ dealerId: tenantIds[0] }) },
      );
      assert.equal(maxRetry.status, 409);
      const blockedCases = [
        {
          name: "consent",
          content: "Hola",
          consent: "unknown",
          ageHours: 0,
          reply: false,
          reason: "consent_not_granted",
        },
        {
          name: "optout",
          content: "STOP",
          consent: "granted",
          ageHours: 0,
          reply: false,
          reason: "opt_out",
        },
        {
          name: "window",
          content: "Hola",
          consent: "granted",
          ageHours: 25,
          reply: false,
          reason: "messaging_window_expired",
        },
        {
          name: "reply",
          content: "Hola",
          consent: "granted",
          ageHours: 0,
          reply: true,
          reason: "client_replied_after_trigger",
        },
      ] as const;
      const blockedEvents: Array<{
        name: string;
        eventId: string;
        contactId: string;
        reason: string;
      }> = [];
      await fixture.query("BEGIN");
      await fixture.query("SET LOCAL ROLE bdc");
      await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantIds[0]]);
      for (const scenario of blockedCases) {
        const blockedContactId = randomUUID();
        const blockedConversationId = randomUUID();
        const triggeringMessageId = randomUUID();
        await fixture.query(
          "INSERT INTO public.contacts (id,tenant_id,provider_contact_id,display_name,preferred_language,consent_state) VALUES ($1::uuid,$2::uuid,$3,$4,'es',$5)",
          [
            blockedContactId,
            tenantIds[0],
            `crm05h:${blockedContactId}`,
            `CRM05H ${scenario.name}`,
            scenario.consent,
          ],
        );
        await fixture.query(
          "INSERT INTO public.conversations (id,tenant_id,contact_id,provider_conversation_id,channel,state) VALUES ($1::uuid,$2::uuid,$3::uuid,$4,'messenger','open')",
          [
            blockedConversationId,
            tenantIds[0],
            blockedContactId,
            `crm05h:${blockedConversationId}`,
          ],
        );
        await fixture.query(
          "INSERT INTO public.messages (id,tenant_id,conversation_id,direction,sender_type,content,created_at) VALUES ($1::uuid,$2::uuid,$3::uuid,'inbound','client',$4,now()-($5::integer*interval '1 hour'))",
          [
            triggeringMessageId,
            tenantIds[0],
            blockedConversationId,
            scenario.content,
            scenario.ageHours,
          ],
        );
        if (scenario.reply)
          await fixture.query(
            "INSERT INTO public.messages (tenant_id,conversation_id,direction,sender_type,content) VALUES ($1::uuid,$2::uuid,'inbound','client','Otra pregunta')",
            [tenantIds[0], blockedConversationId],
          );
        const sourceEvent = (
          await fixture.query<{ id: string }>(
            "SELECT id::text AS id FROM public.automation_event_outbox WHERE tenant_id=$1::uuid AND entity_id=$2::uuid AND event_type='message.received' ORDER BY created_at,id LIMIT 1",
            [tenantIds[0], triggeringMessageId],
          )
        ).rows[0];
        assert.ok(sourceEvent, `trigger event created for ${scenario.name}`);
        blockedEvents.push({
          name: scenario.name,
          eventId: sourceEvent.id,
          contactId: blockedContactId,
          reason: scenario.reason,
        });
      }
      await fixture.query("COMMIT");
      const blockedWorker = new AutomationEngineWorker(apiPool, 20, undefined, true);
      await blockedWorker.start();
      try {
        for (let attempt = 0; attempt < 250; attempt++) {
          const results = await fixture.query<{ event_id: string; status: string }>(
            "SELECT e.id::text AS event_id,r.status FROM public.automation_runs r JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.id=ANY($3::uuid[])",
            [tenantIds[0], deliveryWorkflowId, blockedEvents.map((item) => item.eventId)],
          );
          if (
            results.rows.length === blockedEvents.length &&
            results.rows.every((row) => row.status === "succeeded")
          )
            break;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      } finally {
        await blockedWorker.stop();
      }
      for (const blocked of blockedEvents) {
        const blockedRun = await fixture.query<{ status: string; output: Record<string, unknown> }>(
          "SELECT r.status,s.output_snapshot AS output FROM public.automation_runs r JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id AND s.node_id=$4::uuid WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND r.event_id=$3::uuid",
          [tenantIds[0], deliveryWorkflowId, blocked.eventId, deliveryActionId],
        );
        assert.equal(
          blockedRun.rows[0]?.status,
          "succeeded",
          `${blocked.name} policy block completes without sending`,
        );
        assert.equal(
          blockedRun.rows[0]?.output?.reason,
          blocked.reason,
          `${blocked.name} policy is observable in run history`,
        );
        if (blocked.name === "optout")
          assert.equal(
            (
              await fixture.query<{ consent_state: string }>(
                "SELECT consent_state FROM public.contacts WHERE tenant_id=$1::uuid AND id=$2::uuid",
                [tenantIds[0], blocked.contactId],
              )
            ).rows[0]?.consent_state,
            "denied",
            "STOP permanently updates the contact consent state",
          );
      }
      const contextWorkflow = await request(port, tokens[0]!, "/auth/automation/workflows", {
        method: "POST",
        body: JSON.stringify({ dealerId: tenantIds[0], name: "CRM-05-G message context" }),
      });
      assert.equal(contextWorkflow.status, 201);
      const contextWorkflowId = ((await contextWorkflow.json()) as { workflow: { id: string } })
        .workflow.id;
      const contextTriggerId = randomUUID();
      const contextNodeId = randomUUID();
      const contextTrueEndId = randomUUID();
      const contextFalseEndId = randomUUID();
      const contextEventId = randomUUID();
      const contextMessage = "Synthetic context phrase CRM05G-private";
      const contextDefinition = {
        schemaVersion: 1,
        name: "CRM-05-G message context",
        nodes: [
          {
            id: contextTriggerId,
            type: "trigger.event",
            position: { x: 0, y: 0 },
            config: { eventType: "message.received" },
          },
          {
            id: contextNodeId,
            type: "conversation.evaluate_messages",
            position: { x: 300, y: 0 },
            config: {
              source: "recent",
              operator: "contains",
              text: "CRM05G-private",
              maxMessages: 8,
            },
          },
          {
            id: contextTrueEndId,
            type: "flow.end",
            position: { x: 600, y: 0 },
            config: { outcome: "complete" },
          },
          {
            id: contextFalseEndId,
            type: "flow.end",
            position: { x: 600, y: 180 },
            config: { outcome: "stop" },
          },
        ],
        edges: [
          {
            id: randomUUID(),
            source: contextTriggerId,
            sourcePort: "next",
            target: contextNodeId,
            targetPort: "in",
          },
          {
            id: randomUUID(),
            source: contextNodeId,
            sourcePort: "true",
            target: contextTrueEndId,
            targetPort: "in",
          },
          {
            id: randomUUID(),
            source: contextNodeId,
            sourcePort: "false",
            target: contextFalseEndId,
            targetPort: "in",
          },
        ],
      };
      const saveContext = await request(
        port,
        tokens[0]!,
        `/auth/automation/workflows/${contextWorkflowId}/draft?dealerId=${tenantIds[0]}`,
        {
          method: "PUT",
          body: JSON.stringify({
            dealerId: tenantIds[0],
            name: contextDefinition.name,
            definition: contextDefinition,
            expectedRevision: 1,
          }),
        },
      );
      assert.equal(saveContext.status, 200, "bounded message context draft validates");
      const publishContext = await request(
        port,
        tokens[0]!,
        `/auth/automation/workflows/${contextWorkflowId}/publish`,
        { method: "POST", body: JSON.stringify({ dealerId: tenantIds[0], expectedRevision: 2 }) },
      );
      assert.equal(publishContext.status, 200, "message-context workflows are publishable");
      await fixture.query("BEGIN");
      await fixture.query("SET LOCAL ROLE bdc");
      await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantIds[0]]);
      await fixture.query(
        "INSERT INTO public.messages (tenant_id,conversation_id,direction,sender_type,content) VALUES ($1::uuid,$2::uuid,'inbound','client',$3)",
        [tenantIds[0], conversationId, contextMessage],
      );
      await fixture.query(
        `INSERT INTO public.automation_event_outbox (id,tenant_id,event_type,origin,actor_type,actor_id,entity_type,entity_id,payload)
       VALUES ($1::uuid,$2::uuid,'message.received','system','contact','crm05g-e2e','message',$3::uuid,$4::jsonb)`,
        [
          contextEventId,
          tenantIds[0],
          randomUUID(),
          JSON.stringify({ conversationId, contactId, channel: "messenger", senderType: "client" }),
        ],
      );
      await fixture.query("COMMIT");
      const contextWorker = new AutomationEngineWorker(apiPool, 20);
      await contextWorker.start();
      let contextRun:
        | {
            status: string;
            step_status: string | null;
            input_snapshot: unknown;
            output_snapshot: unknown;
          }
        | undefined;
      try {
        for (let attempt = 0; attempt < 100; attempt++) {
          contextRun = (
            await fixture.query<{
              status: string;
              step_status: string | null;
              input_snapshot: unknown;
              output_snapshot: unknown;
            }>(
              `SELECT r.status,s.status AS step_status,s.input_snapshot,s.output_snapshot FROM public.automation_runs r
             JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id
             LEFT JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id AND s.node_id=$3::uuid
            WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.id=$4::uuid`,
              [tenantIds[0], contextWorkflowId, contextNodeId, contextEventId],
            )
          ).rows[0];
          if (contextRun?.status === "succeeded") break;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      } finally {
        await contextWorker.stop();
      }
      assert.equal(contextRun?.status, "succeeded", "message context evaluation completes");
      assert.equal(contextRun?.step_status, "succeeded");
      assert.equal(
        JSON.stringify(contextRun?.output_snapshot).includes(contextMessage),
        false,
        "message text never enters the persisted run output",
      );
      assert.equal(
        JSON.stringify(contextRun?.input_snapshot).includes(contextMessage),
        false,
        "message text never enters the persisted step input",
      );
      assert.deepEqual(contextRun?.output_snapshot, {
        matched: true,
        inspectedCount: 1,
        matchingCount: 1,
        selectedPort: "true",
      });

      const classificationWorkflow = await request(port, tokens[0]!, "/auth/automation/workflows", {
        method: "POST",
        body: JSON.stringify({ dealerId: tenantIds[0], name: "CRM-05-G AI classification" }),
      });
      assert.equal(classificationWorkflow.status, 201);
      const classificationWorkflowId = (
        (await classificationWorkflow.json()) as { workflow: { id: string } }
      ).workflow.id;
      const classificationTriggerId = randomUUID();
      const classificationNodeId = randomUUID();
      const classificationTrueEndId = randomUUID();
      const classificationFalseEndId = randomUUID();
      const classificationDefinition = {
        schemaVersion: 1,
        name: "CRM-05-G AI classification",
        nodes: [
          {
            id: classificationTriggerId,
            type: "trigger.event",
            position: { x: 0, y: 0 },
            config: { eventType: "message.received" },
          },
          {
            id: classificationNodeId,
            type: "conversation.classify_intent",
            position: { x: 300, y: 0 },
            config: { question: "¿El cliente pregunta por financiación?", maxMessages: 3 },
          },
          {
            id: classificationTrueEndId,
            type: "flow.end",
            position: { x: 600, y: 0 },
            config: { outcome: "complete" },
          },
          {
            id: classificationFalseEndId,
            type: "flow.end",
            position: { x: 600, y: 180 },
            config: { outcome: "stop" },
          },
        ],
        edges: [
          {
            id: randomUUID(),
            source: classificationTriggerId,
            sourcePort: "next",
            target: classificationNodeId,
            targetPort: "in",
          },
          {
            id: randomUUID(),
            source: classificationNodeId,
            sourcePort: "true",
            target: classificationTrueEndId,
            targetPort: "in",
          },
          {
            id: randomUUID(),
            source: classificationNodeId,
            sourcePort: "false",
            target: classificationFalseEndId,
            targetPort: "in",
          },
        ],
      };
      const saveClassification = await request(
        port,
        tokens[0]!,
        `/auth/automation/workflows/${classificationWorkflowId}/draft?dealerId=${tenantIds[0]}`,
        {
          method: "PUT",
          body: JSON.stringify({
            dealerId: tenantIds[0],
            name: classificationDefinition.name,
            definition: classificationDefinition,
            expectedRevision: 1,
          }),
        },
      );
      assert.equal(saveClassification.status, 200, "bounded classification draft validates");
      const disabledApp = express();
      disabledApp.use(express.json());
      disabledApp.use("/auth", createIdentityRouter(apiPool, { production: false }));
      const disabledServer = disabledApp.listen(0, "127.0.0.1");
      await once(disabledServer, "listening");
      const disabledAddress = disabledServer.address();
      assert.ok(disabledAddress && typeof disabledAddress !== "string");
      try {
        const blockedPublish = await request(
          disabledAddress.port,
          tokens[0]!,
          `/auth/automation/workflows/${classificationWorkflowId}/publish`,
          { method: "POST", body: JSON.stringify({ dealerId: tenantIds[0], expectedRevision: 2 }) },
        );
        assert.equal(
          blockedPublish.status,
          400,
          "classification cannot be published when the local feature flag is disabled",
        );
        assert.match(
          ((await blockedPublish.json()) as { error: string }).error,
          /no está habilitada/,
        );
      } finally {
        await new Promise<void>((resolve, reject) =>
          disabledServer.close((error) => (error ? reject(error) : resolve())),
        );
      }
      const publishClassification = await request(
        port,
        tokens[0]!,
        `/auth/automation/workflows/${classificationWorkflowId}/publish`,
        { method: "POST", body: JSON.stringify({ dealerId: tenantIds[0], expectedRevision: 2 }) },
      );
      assert.equal(
        publishClassification.status,
        200,
        "classification workflows publish only when local AI is enabled",
      );
      const classificationConversationId = randomUUID();
      const classificationEventId = randomUUID();
      const syntheticIntentText = "Estoy buscando financiar un auto y quiero conocer opciones.";
      await fixture.query("BEGIN");
      await fixture.query("SET LOCAL ROLE bdc");
      await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantIds[0]]);
      await fixture.query(
        "INSERT INTO public.conversations (id,tenant_id,contact_id,provider_conversation_id,channel,state) VALUES ($1::uuid,$2::uuid,$3::uuid,$4,'messenger','open')",
        [classificationConversationId, tenantIds[0], contactId, `crm05g-ai:${randomUUID()}`],
      );
      for (let index = 0; index < 7; index++)
        await fixture.query(
          `INSERT INTO public.messages (tenant_id,conversation_id,direction,sender_type,content,created_at) VALUES ($1::uuid,$2::uuid,'inbound','client',$3,now()+($4::integer * interval '1 second'))`,
          [
            tenantIds[0],
            classificationConversationId,
            index === 6 ? syntheticIntentText : `Synthetic intent context ${index}`,
            index,
          ],
        );
      await fixture.query(
        `INSERT INTO public.automation_event_outbox (id,tenant_id,event_type,origin,actor_type,actor_id,entity_type,entity_id,payload) VALUES ($1::uuid,$2::uuid,'message.received','system','contact','crm05g-classify','message',$3::uuid,$4::jsonb)`,
        [
          classificationEventId,
          tenantIds[0],
          randomUUID(),
          JSON.stringify({
            conversationId: classificationConversationId,
            contactId,
            channel: "messenger",
            senderType: "client",
          }),
        ],
      );
      await fixture.query("COMMIT");
      let classifierInput:
        { question: string; messages: Array<{ direction: string; content: string }> } | undefined;
      const classificationWorker = new AutomationEngineWorker(apiPool, 20, async (input) => {
        classifierInput = input;
        return {
          matched: input.messages.some((message) => message.content.includes("financiar")),
          confidence: 0.94,
        };
      });
      let classifiedRun:
        | {
            status: string;
            step_status: string | null;
            input_snapshot: unknown;
            output_snapshot: unknown;
          }
        | undefined;
      try {
        await classificationWorker.start();
        for (let attempt = 0; attempt < 150; attempt++) {
          classifiedRun = (
            await fixture.query<{
              status: string;
              step_status: string | null;
              input_snapshot: unknown;
              output_snapshot: unknown;
            }>(
              `SELECT r.status,s.status AS step_status,s.input_snapshot,s.output_snapshot FROM public.automation_runs r
             JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id
             LEFT JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id AND s.node_id=$3::uuid
            WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.id=$4::uuid`,
              [tenantIds[0], classificationWorkflowId, classificationNodeId, classificationEventId],
            )
          ).rows[0];
          if (classifiedRun?.status === "succeeded") break;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      } finally {
        await classificationWorker.stop();
      }
      assert.equal(
        classifiedRun?.status,
        "succeeded",
        "intent classification reaches its true route",
      );
      assert.equal(classifiedRun?.step_status, "succeeded");
      assert.equal(classifierInput?.question, "¿El cliente pregunta por financiación?");
      assert.equal(
        classifierInput?.messages.length,
        3,
        "only the configured latest messages leave the database",
      );
      assert.equal(classifierInput?.messages.at(-1)?.content, syntheticIntentText);
      assert.equal(
        JSON.stringify(classifiedRun?.input_snapshot).includes(syntheticIntentText),
        false,
        "classification step input never stores customer message content",
      );
      assert.equal(
        JSON.stringify(classifiedRun?.output_snapshot).includes(syntheticIntentText),
        false,
        "classification output never stores customer message content",
      );
      assert.deepEqual(classifiedRun?.output_snapshot, {
        matched: true,
        confidence: 0.94,
        selectedPort: "true",
        inspectedCount: 3,
      });

      const boundaryConversationId = randomUUID();
      const boundaryEventId = randomUUID();
      await fixture.query("BEGIN");
      await fixture.query("SET LOCAL ROLE bdc");
      await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantIds[0]]);
      await fixture.query(
        "INSERT INTO public.conversations (id,tenant_id,contact_id,provider_conversation_id,channel,state) VALUES ($1::uuid,$2::uuid,$3::uuid,$4,'messenger','open')",
        [boundaryConversationId, tenantIds[0], contactId, `crm05g-boundary:${randomUUID()}`],
      );
      for (let index = 0; index < 9; index++) {
        await fixture.query(
          `INSERT INTO public.messages (tenant_id,conversation_id,direction,sender_type,content,created_at)
         VALUES ($1::uuid,$2::uuid,'inbound','client',$3,now()+($4::integer * interval '1 second'))`,
          [
            tenantIds[0],
            boundaryConversationId,
            index === 0 ? "CRM05G-private-oldest" : `newer context message ${index}`,
            index,
          ],
        );
      }
      await fixture.query(
        `INSERT INTO public.automation_event_outbox (id,tenant_id,event_type,origin,actor_type,actor_id,entity_type,entity_id,payload)
       VALUES ($1::uuid,$2::uuid,'message.received','system','contact','crm05g-boundary','message',$3::uuid,$4::jsonb)`,
        [
          boundaryEventId,
          tenantIds[0],
          randomUUID(),
          JSON.stringify({
            conversationId: boundaryConversationId,
            contactId,
            channel: "messenger",
            senderType: "client",
          }),
        ],
      );
      await fixture.query("COMMIT");
      const boundaryWorker = new AutomationEngineWorker(apiPool, 20);
      await boundaryWorker.start();
      let boundaryRun:
        { status: string; step_status: string | null; output_snapshot: unknown } | undefined;
      try {
        for (let attempt = 0; attempt < 400; attempt++) {
          boundaryRun = (
            await fixture.query<{
              status: string;
              step_status: string | null;
              output_snapshot: unknown;
            }>(
              `SELECT r.status,s.status AS step_status,s.output_snapshot FROM public.automation_runs r
             JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id
             LEFT JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id AND s.node_id=$3::uuid
            WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.id=$4::uuid`,
              [tenantIds[0], contextWorkflowId, contextNodeId, boundaryEventId],
            )
          ).rows[0];
          if (boundaryRun?.status === "succeeded") break;
          await new Promise((resolve) => setTimeout(resolve, 30));
        }
      } finally {
        await boundaryWorker.stop();
      }
      assert.deepEqual(
        boundaryRun,
        {
          status: "succeeded",
          step_status: "succeeded",
          output_snapshot: {
            matched: false,
            inspectedCount: 8,
            matchingCount: 0,
            selectedPort: "false",
          },
        },
        "the bounded recent search excludes the ninth oldest message and selects false",
      );

      const crm05gForeignContactId = randomUUID();
      const crm05gForeignConversationId = randomUUID();
      const foreignEventId = randomUUID();
      const foreignMessage = "CRM05G cross dealer private content";
      await fixture.query("BEGIN");
      await fixture.query("SET LOCAL ROLE bdc");
      await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantIds[1]]);
      await fixture.query(
        "INSERT INTO public.contacts (id,tenant_id,provider_contact_id,display_name) VALUES ($1::uuid,$2::uuid,$3,'CRM-05-G foreign synthetic')",
        [crm05gForeignContactId, tenantIds[1], `crm05g:${randomUUID()}`],
      );
      await fixture.query(
        "INSERT INTO public.conversations (id,tenant_id,contact_id,provider_conversation_id,channel,state) VALUES ($1::uuid,$2::uuid,$3::uuid,$4,'messenger','open')",
        [
          crm05gForeignConversationId,
          tenantIds[1],
          crm05gForeignContactId,
          `crm05g-foreign:${randomUUID()}`,
        ],
      );
      await fixture.query(
        "INSERT INTO public.messages (tenant_id,conversation_id,direction,sender_type,content) VALUES ($1::uuid,$2::uuid,'inbound','client',$3)",
        [tenantIds[1], crm05gForeignConversationId, foreignMessage],
      );
      await fixture.query("COMMIT");
      await fixture.query("BEGIN");
      await fixture.query("SET LOCAL ROLE bdc");
      await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantIds[0]]);
      await fixture.query(
        `INSERT INTO public.automation_event_outbox (id,tenant_id,event_type,origin,actor_type,actor_id,entity_type,entity_id,payload)
       VALUES ($1::uuid,$2::uuid,'message.received','system','contact','crm05g-cross-tenant','message',$3::uuid,$4::jsonb)`,
        [
          foreignEventId,
          tenantIds[0],
          randomUUID(),
          JSON.stringify({
            conversationId: crm05gForeignConversationId,
            contactId,
            channel: "messenger",
            senderType: "client",
          }),
        ],
      );
      await fixture.query("COMMIT");
      let foreignIntentModelCalls = 0;
      const crossTenantWorker = new AutomationEngineWorker(apiPool, 20, async (input) => {
        if (JSON.stringify(input).includes(foreignMessage)) foreignIntentModelCalls++;
        return { matched: false, confidence: 0.1 };
      });
      await crossTenantWorker.start();
      let crossTenantRun:
        { status: string; last_error: string | null; output_snapshot: unknown } | undefined;
      try {
        for (let attempt = 0; attempt < 150; attempt++) {
          crossTenantRun = (
            await fixture.query<{
              status: string;
              last_error: string | null;
              output_snapshot: unknown;
            }>(
              `SELECT r.status,r.last_error,s.output_snapshot FROM public.automation_runs r
             JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id
             LEFT JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id AND s.node_id=$3::uuid
            WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.id=$4::uuid`,
              [tenantIds[0], contextWorkflowId, contextNodeId, foreignEventId],
            )
          ).rows[0];
          if (crossTenantRun?.last_error) break;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      } finally {
        await crossTenantWorker.stop();
      }
      assert.equal(
        crossTenantRun?.last_error,
        "unknown",
        "cross-dealer failure is redacted before persistence",
      );
      assert.equal(
        JSON.stringify(crossTenantRun).includes(foreignMessage),
        false,
        "cross-tenant content is neither read into outputs nor logged",
      );
      assert.equal(crossTenantRun?.output_snapshot, null);
      let foreignClassificationRun:
        { status: string; last_error: string | null; output_snapshot: unknown } | undefined;
      for (let attempt = 0; attempt < 150; attempt++) {
        foreignClassificationRun = (
          await fixture.query<{
            status: string;
            last_error: string | null;
            output_snapshot: unknown;
          }>(
            `SELECT r.status,r.last_error,s.output_snapshot FROM public.automation_runs r
           JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id
           LEFT JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id AND s.node_id=$3::uuid
          WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.id=$4::uuid`,
            [tenantIds[0], classificationWorkflowId, classificationNodeId, foreignEventId],
          )
        ).rows[0];
        if (foreignClassificationRun?.last_error) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.equal(
        foreignClassificationRun?.last_error,
        "unknown",
        "cross-dealer classification failure is redacted before persistence",
      );
      assert.equal(
        foreignIntentModelCalls,
        0,
        "cross-dealer conversation data is rejected before any model call",
      );
      assert.equal(
        JSON.stringify(foreignClassificationRun).includes(foreignMessage),
        false,
        "cross-dealer message text never enters classifier logs",
      );
      assert.equal(foreignClassificationRun?.output_snapshot, null);

      const controlTriggerId = randomUUID();
      const controlEndId = randomUUID();
      const eventId = randomUUID();
      const runId = randomUUID();
      const snapshot = {
        schemaVersion: 1,
        name: "Run controls E2E",
        nodes: [
          {
            id: controlTriggerId,
            type: "trigger.event",
            position: { x: 0, y: 0 },
            config: { eventType: "message.received" },
          },
          {
            id: controlEndId,
            type: "flow.end",
            position: { x: 300, y: 0 },
            config: { outcome: "complete" },
          },
        ],
        edges: [
          {
            id: randomUUID(),
            source: controlTriggerId,
            sourcePort: "next",
            target: controlEndId,
            targetPort: "in",
          },
        ],
      };
      await fixture.query("BEGIN");
      await fixture.query("SET LOCAL ROLE bdc");
      await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantIds[0]]);
      await fixture.query(
        `INSERT INTO public.automation_event_outbox (id,tenant_id,event_type,origin,actor_type,entity_type,entity_id,payload)
       VALUES ($1::uuid,$2::uuid,'message.received','system','contact','message',$3::uuid,'{}'::jsonb)`,
        [eventId, tenantIds[0], randomUUID()],
      );
      await fixture.query(
        `INSERT INTO public.automation_runs (id,tenant_id,workflow_id,event_id,generation,workflow_revision,event_type,event_snapshot,workflow_snapshot,current_node_id,status,attempts)
       VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,1,1,'message.received',$5::jsonb,$6::jsonb,$7::uuid,'dead_letter',5)`,
        [
          runId,
          tenantIds[0],
          created.workflow.id,
          eventId,
          JSON.stringify({
            schemaVersion: 1,
            eventId,
            tenantId: tenantIds[0],
            type: "message.received",
            occurredAt: new Date().toISOString(),
            origin: "system",
            actor: { type: "contact" },
            entity: { type: "message", id: randomUUID() },
            payload: {},
          }),
          JSON.stringify(snapshot),
          controlTriggerId,
        ],
      );
      await fixture.query("COMMIT");

      const runsResponse = await request(
        port,
        tokens[0]!,
        `/auth/automation/workflows/${created.workflow.id}/runs?dealerId=${tenantIds[0]}`,
      );
      assert.equal(runsResponse.status, 200);
      const runsBody = (await runsResponse.json()) as {
        runs: Array<{ id: string; status: string }>;
      };
      assert.equal(runsBody.runs[0]?.status, "dead_letter");
      const crossTenantRuns = await request(
        port,
        tokens[1]!,
        `/auth/automation/workflows/${created.workflow.id}/runs?dealerId=${tenantIds[0]}`,
      );
      assert.equal(crossTenantRuns.status, 403);
      const retry = await request(port, tokens[0]!, `/auth/automation/runs/${runId}/retry`, {
        method: "POST",
        body: JSON.stringify({ dealerId: tenantIds[0] }),
      });
      assert.equal(retry.status, 200);
      assert.equal(((await retry.json()) as { run: { status: string } }).run.status, "queued");
      const requestKey = randomUUID();
      const replay = await request(port, tokens[0]!, `/auth/automation/runs/${runId}/replay`, {
        method: "POST",
        body: JSON.stringify({ dealerId: tenantIds[0], requestKey }),
      });
      assert.equal(replay.status, 201);
      const replayBody = (await replay.json()) as {
        run: { id: string; generation: number; status: string };
      };
      assert.equal(replayBody.run.generation, 2);
      assert.equal(replayBody.run.status, "queued");
      const replayDuplicate = await request(
        port,
        tokens[0]!,
        `/auth/automation/runs/${runId}/replay`,
        { method: "POST", body: JSON.stringify({ dealerId: tenantIds[0], requestKey }) },
      );
      assert.equal(replayDuplicate.status, 201);
      assert.equal(
        ((await replayDuplicate.json()) as { run: { id: string } }).run.id,
        replayBody.run.id,
      );
      const cancel = await request(
        port,
        tokens[0]!,
        `/auth/automation/runs/${replayBody.run.id}/cancel`,
        { method: "POST", body: JSON.stringify({ dealerId: tenantIds[0] }) },
      );
      assert.equal(cancel.status, 200);
      assert.equal(((await cancel.json()) as { run: { status: string } }).run.status, "cancelled");
    } finally {
      if (server) {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server!.close(() => resolve()));
      }
      if (metaSimulator?.listening) {
        metaSimulator.closeAllConnections();
        await new Promise<void>((resolve) => metaSimulator!.close(() => resolve()));
      }
      await fixture
        .query("DELETE FROM public.app_sessions WHERE token_hash = ANY($1::text[])", [hashes])
        .catch(() => undefined);
      await fixture
        .query("DELETE FROM public.tenants WHERE dealer_id = ANY($1::uuid[])", [tenantIds])
        .catch(() => undefined);
      if (userIds.length)
        await fixture
          .query("DELETE FROM public.app_users WHERE id = ANY($1::uuid[])", [userIds])
          .catch(() => undefined);
      if (roundRobinAdvisorIds.length)
        await fixture
          .query("DELETE FROM public.app_users WHERE id = ANY($1::uuid[])", [roundRobinAdvisorIds])
          .catch(() => undefined);
      await fixture
        .query("DELETE FROM public.app_users WHERE id=$1::uuid", [managerId])
        .catch(() => undefined);
      await fixture
        .query("DELETE FROM public.app_users WHERE id=$1::uuid", [otherManagerId])
        .catch(() => undefined);
      fixture.release();
      await apiPool.end();
      await pool.end();
    }
  },
);

test(
  "the local CRM database triggers emit every webhook catalog event",
  { skip: !enabled },
  async () => {
    const ssl = ["1", "true", "yes"].includes((process.env.PGSSL ?? "").toLowerCase())
      ? { rejectUnauthorized: false }
      : undefined;
    const fixture = new Pool({ connectionString: process.env.DATABASE_URL, ssl });
    const tenantId = randomUUID();
    const userId = randomUUID();
    let transactionOpen = false;
    try {
      await ensureAdminAuditTable(fixture);
      await ensureWebhookTables(fixture);
      await ensureConversationWorkflowColumns(fixture);
      await ensureConversationMessageDelivery(fixture);
      await ensureOpportunitiesTable(fixture);
      await ensureAppointmentsTables(fixture);
      await ensureTasksTable(fixture);
      await ensureNotificationsTable(fixture);
      await ensureAutomationWorkflows(fixture);
      await ensureAutomationEventOutbox(fixture);
      await ensureAutomationEngine(fixture);
      await ensureAutomationWebhookDeliveries(fixture);
      await ensureTenantRowLevelSecurity(fixture);
      await ensureRuntimeRolePrivileges(fixture);

      await fixture.query(
        "INSERT INTO public.app_users (id,email,display_name,account_type,status) VALUES ($1::uuid,$2,$3,'user','active')",
        [userId, `event-catalog-${tenantId}@example.test`, "Event catalog E2E"],
      );
      await fixture.query(
        `INSERT INTO public.tenants (dealer_id,dealer_name,timezone,policy_version,status,sofia_enabled,qualification_flow_enabled,qualification_signal_enabled)
       VALUES ($1::uuid,'Event catalog E2E','America/New_York','event-catalog-e2e','active',false,false,false)`,
        [tenantId],
      );

      await fixture.query("BEGIN");
      transactionOpen = true;
      await fixture.query("SET LOCAL ROLE bdc");
      await fixture.query(
        "SELECT set_config('app.tenant_id',$1,true),set_config('app.user_id',$2,true)",
        [tenantId, userId],
      );

      const contactId = randomUUID();
      const conversationId = randomUUID();
      const opportunityId = randomUUID();
      const appointmentId = randomUUID();
      await fixture.query(
        "INSERT INTO public.contacts (id,tenant_id,provider_contact_id,display_name) VALUES ($1::uuid,$2::uuid,$3,$4)",
        [contactId, tenantId, `manual:${randomUUID()}`, "Webhook catalog contact"],
      );
      await fixture.query(
        "UPDATE public.contacts SET display_name='Webhook catalog contact updated',phone='+12025550193' WHERE tenant_id=$1::uuid AND id=$2::uuid",
        [tenantId, contactId],
      );

      await fixture.query(
        "INSERT INTO public.conversations (id,tenant_id,contact_id,provider_conversation_id,channel,state) VALUES ($1::uuid,$2::uuid,$3::uuid,$4,'messenger','open')",
        [conversationId, tenantId, contactId, `event-catalog:${conversationId}`],
      );
      await fixture.query(
        "UPDATE public.conversations SET assigned_user_id=$3::uuid,state='closed' WHERE tenant_id=$1::uuid AND id=$2::uuid",
        [tenantId, conversationId, userId],
      );
      await fixture.query(
        "INSERT INTO public.messages (tenant_id,conversation_id,direction,sender_type,content,status) VALUES ($1::uuid,$2::uuid,'inbound','client','Inbound catalog test','received')",
        [tenantId, conversationId],
      );
      const outboundMessage = await fixture.query<{ id: string }>(
        "INSERT INTO public.messages (tenant_id,conversation_id,direction,sender_type,sender_user_id,content,status) VALUES ($1::uuid,$2::uuid,'outbound','staff',$3::uuid,'Outbound catalog test','pending') RETURNING id::text AS id",
        [tenantId, conversationId, userId],
      );
      await fixture.query(
        "UPDATE public.messages SET status='sent' WHERE tenant_id=$1::uuid AND id=$2::uuid",
        [tenantId, outboundMessage.rows[0]!.id],
      );

      await fixture.query(
        "INSERT INTO public.opportunities (id,tenant_id,contact_id,title,contact_name,amount_cents,stage) VALUES ($1::uuid,$2::uuid,$3::uuid,'Catalog opportunity','Webhook catalog contact',1000,'new')",
        [opportunityId, tenantId, contactId],
      );
      await fixture.query(
        "UPDATE public.opportunities SET stage='working',assigned_user_id=$3::uuid,next_action='Call QA',next_action_at=current_date,archived_at=now() WHERE tenant_id=$1::uuid AND id=$2::uuid",
        [tenantId, opportunityId, userId],
      );
      await fixture.query(
        "UPDATE public.opportunities SET archived_at=NULL WHERE tenant_id=$1::uuid AND id=$2::uuid",
        [tenantId, opportunityId],
      );

      await fixture.query(
        "INSERT INTO public.appointments (id,tenant_id,contact_id,title,starts_at,ends_at,status) VALUES ($1::uuid,$2::uuid,$3::uuid,'Catalog appointment',now()+interval '1 day',now()+interval '1 day 1 hour','scheduled')",
        [appointmentId, tenantId, contactId],
      );
      await fixture.query(
        "UPDATE public.appointments SET title='Catalog appointment updated' WHERE tenant_id=$1::uuid AND id=$2::uuid",
        [tenantId, appointmentId],
      );
      await fixture.query(
        "UPDATE public.appointments SET status='confirmed',starts_at=starts_at+interval '1 day',ends_at=ends_at+interval '1 day' WHERE tenant_id=$1::uuid AND id=$2::uuid",
        [tenantId, appointmentId],
      );

      const eventRows = await fixture.query<{ event_type: string; total: number }>(
        "SELECT event_type,COUNT(*)::int AS total FROM public.automation_event_outbox WHERE tenant_id=$1::uuid GROUP BY event_type ORDER BY event_type",
        [tenantId],
      );
      assert.deepEqual(
        eventRows.rows.map((row) => row.event_type),
        [...AUTOMATION_EVENT_TYPES].sort(),
        "real database triggers emit every selectable webhook event",
      );
      assert.equal(
        eventRows.rows.find((row) => row.event_type === "appointment.updated")?.total,
        2,
        "an appointment time/status update emits both its specific events and the general update event",
      );
      assert.ok(
        eventRows.rows
          .filter((row) => row.event_type !== "appointment.updated")
          .every((row) => row.total === 1),
        "each other sample mutation emits one event of its type",
      );
      const invalidPayloads = await fixture.query<{ event_type: string; payload: unknown }>(
        "SELECT event_type,payload FROM public.automation_event_outbox WHERE tenant_id=$1::uuid AND jsonb_typeof(payload)<>'object'",
        [tenantId],
      );
      assert.deepEqual(invalidPayloads.rows, [], "every emitted event carries an object payload");
      await fixture.query("COMMIT");
      transactionOpen = false;
    } finally {
      if (transactionOpen) await fixture.query("ROLLBACK").catch(() => undefined);
      await fixture
        .query("DELETE FROM public.tenants WHERE dealer_id=$1::uuid", [tenantId])
        .catch(() => undefined);
      await fixture
        .query("DELETE FROM public.app_users WHERE id=$1::uuid", [userId])
        .catch(() => undefined);
      await fixture.end();
    }
  },
);
