import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import express from "express";
import { Pool } from "pg";
import test from "node:test";
import { ensureAdminAuditTable } from "@/features/identity/infrastructure/persistence/postgres/admin-audit.migration";
import { ensureTenantRowLevelSecurity } from "@/features/identity/infrastructure/persistence/postgres/tenant-rls.migration";
import { createIdentityRouter } from "@/features/identity/presentation/http/identity.routes";
import { ensureAutomationWorkflows } from "@/modules/automations/infrastructure/persistence/postgres/automation-workflows.migration";
import { ensureAutomationEventOutbox } from "@/modules/automations/infrastructure/persistence/postgres/automation-event-outbox.migration";
import { ensureAutomationEngine } from "@/modules/automations/infrastructure/persistence/postgres/automation-engine.migration";
import { ensureRuntimeRolePrivileges } from "@/infrastructure/database/runtime-role.migration";
import { AutomationEngineWorker } from "@/modules/automations/application/automation-engine.worker";
import { ensureOpportunitiesTable } from "@/features/opportunities/infrastructure/persistence/postgres/opportunities.migration";
import { ensureWebhookTables } from "@/modules/webhooks/infrastructure/persistence/postgres/webhooks.migration";
import { ensureConversationWorkflowColumns } from "@/features/contacts/infrastructure/persistence/postgres/conversation-workflow.migration";
import { ensureAppointmentsTables } from "@/features/appointments/infrastructure/persistence/postgres/appointments.migration";
import { ensureTasksTable } from "@/features/tasks/infrastructure/persistence/postgres/tasks.migration";
import { ensureNotificationsTable } from "@/features/notifications/infrastructure/persistence/postgres/notifications.migration";

const enabled = process.env.AUTOMATION_WORKFLOWS_E2E === "1" && Boolean(process.env.DATABASE_URL);
test("local automation workflow drafts persist revisions and remain dealer-scoped", { skip: !enabled }, async () => {
  const ssl = ["1", "true", "yes"].includes((process.env.PGSSL ?? "").toLowerCase()) ? { rejectUnauthorized: false } : undefined;
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl });
  const apiPool = new Pool({ connectionString: process.env.RUNTIME_DATABASE_URL ?? process.env.DATABASE_URL, ssl, ...(process.env.RUNTIME_DATABASE_URL ? {} : { options: "-c role=bdc" }) });
  const migrationPool = new Pool({ connectionString: process.env.DATABASE_MIGRATION_URL ?? process.env.DATABASE_URL, ssl });
  await ensureAdminAuditTable(migrationPool); await ensureWebhookTables(migrationPool); await ensureConversationWorkflowColumns(migrationPool); await ensureOpportunitiesTable(migrationPool); await ensureAppointmentsTables(migrationPool); await ensureTasksTable(migrationPool); await ensureNotificationsTable(migrationPool); await ensureAutomationWorkflows(migrationPool); await ensureAutomationEventOutbox(migrationPool); await ensureAutomationEngine(migrationPool); await ensureTenantRowLevelSecurity(migrationPool); await ensureRuntimeRolePrivileges(migrationPool); await migrationPool.end();
  const fixture = await pool.connect();
  const tenantIds = [randomUUID(), randomUUID()]; const userIds: string[] = [];
  const tokens = tenantIds.map(() => randomBytes(32).toString("base64url")); const hashes = tokens.map((token) => createHash("sha256").update(token).digest("hex"));
  const app = express(); app.use(express.json()); app.use("/auth", createIdentityRouter(apiPool, { production: false, automationAiClassificationEnabled: true }));
  let server: ReturnType<typeof app.listen> | undefined;
  const request = (port: number, token: string, path: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${port}${path}`, { ...init, headers: { cookie: `bdc_os_session=${token}`, ...(init.body ? { "content-type": "application/json" } : {}), ...init.headers } });
  try {
    const users = await Promise.all(tenantIds.map((_, i) => fixture.query<{ id: string }>("INSERT INTO public.app_users (email,display_name,account_type,status) VALUES ($1,$2,'user','active') RETURNING id::text AS id", [`crm05d-${randomUUID()}@example.test`, `CRM05D Dealer ${i + 1}`])));
    userIds.push(...users.map((result) => result.rows[0]!.id));
    for (const [i, tenantId] of tenantIds.entries()) {
      await fixture.query("BEGIN"); await fixture.query("SET LOCAL ROLE bdc"); await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantId]);
      await fixture.query("INSERT INTO public.tenants (dealer_id,dealer_name,timezone,policy_version,status,sofia_enabled,qualification_flow_enabled,qualification_signal_enabled) VALUES ($1,$2,'America/New_York','crm05d-e2e','active',false,false,false)", [tenantId, `CRM05D E2E Dealer ${i + 1}`]);
      await fixture.query("INSERT INTO public.user_tenant_memberships (user_id,tenant_id) VALUES ($1,$2)", [userIds[i], tenantId]); await fixture.query("COMMIT");
      await fixture.query("INSERT INTO public.app_sessions (user_id,token_hash,expires_at) VALUES ($1,$2,now()+interval '15 minutes')", [userIds[i], hashes[i]]);
    }
    server = app.listen(0, "127.0.0.1"); await once(server, "listening"); const address = server.address(); assert.ok(address && typeof address !== "string"); const port = address.port;
    const create = await request(port, tokens[0]!, "/auth/automation/workflows", { method: "POST", body: JSON.stringify({ dealerId: tenantIds[0], name: "New message follow-up" }) }); assert.equal(create.status, 201, await create.clone().text());
    const created = await create.json() as { workflow: { id: string; draft: { revision: number; definition: { name: string }; }; published: unknown }; validationIssues: Array<{ code: string }> };
    assert.equal(created.workflow.draft.revision, 1); assert.equal(created.workflow.published, null); assert.ok(created.validationIssues.some((issue) => issue.code === "missing_trigger"));
    const folderName = `Seguimiento ${randomUUID().slice(0, 8)}`;
    const createFolder = await request(port, tokens[0]!, "/auth/automation/workflow-folders", { method: "POST", body: JSON.stringify({ dealerId: tenantIds[0], name: folderName }) });
    assert.equal(createFolder.status, 201, await createFolder.clone().text());
    const createdFolder = await createFolder.json() as { folder: { id: string; name: string; workflowCount: number } };
    assert.equal(createdFolder.folder.name, folderName); assert.equal(createdFolder.folder.workflowCount, 0);
    const duplicateFolder = await request(port, tokens[0]!, "/auth/automation/workflow-folders", { method: "POST", body: JSON.stringify({ dealerId: tenantIds[0], name: folderName.toLocaleLowerCase("es") }) });
    assert.equal(duplicateFolder.status, 409, "folder names are unique case-insensitively per dealer");
    const otherDealerFolderResponse = await request(port, tokens[1]!, "/auth/automation/workflow-folders", { method: "POST", body: JSON.stringify({ dealerId: tenantIds[1], name: folderName }) });
    assert.equal(otherDealerFolderResponse.status, 201);
    const otherDealerFolder = await otherDealerFolderResponse.json() as { folder: { id: string } };
    const crossDealerFolderMove = await request(port, tokens[0]!, `/auth/automation/workflows/${created.workflow.id}/folder`, { method: "PUT", body: JSON.stringify({ dealerId: tenantIds[0], folderId: otherDealerFolder.folder.id }) });
    assert.equal(crossDealerFolderMove.status, 404, "a workflow cannot be moved into another dealer's folder");
    const moveToFolder = await request(port, tokens[0]!, `/auth/automation/workflows/${created.workflow.id}/folder`, { method: "PUT", body: JSON.stringify({ dealerId: tenantIds[0], folderId: createdFolder.folder.id }) });
    assert.equal(moveToFolder.status, 200, await moveToFolder.clone().text());
    const moved = await moveToFolder.json() as { workflow: { id: string; folderId: string } };
    assert.equal(moved.workflow.folderId, createdFolder.folder.id);
    const foldersAfterMove = await request(port, tokens[0]!, `/auth/automation/workflow-folders?dealerId=${tenantIds[0]}`);
    const foldersAfterMoveBody = await foldersAfterMove.json() as { folders: Array<{ id: string; workflowCount: number }> };
    assert.deepEqual(foldersAfterMoveBody.folders.map((folder) => [folder.id, folder.workflowCount]), [[createdFolder.folder.id, 1]]);
    const draft = { schemaVersion: 1, name: "New message follow-up", nodes: [], edges: [] };
    const saved = await request(port, tokens[0]!, `/auth/automation/workflows/${created.workflow.id}/draft?dealerId=${tenantIds[0]}`, { method: "PUT", body: JSON.stringify({ dealerId: tenantIds[0], name: draft.name, definition: draft, expectedRevision: 1 }) }); assert.equal(saved.status, 200);
    const savedBody = await saved.json() as { workflow: { draft: { revision: number } }; validationIssues: Array<{ code: string }> };
    assert.equal(savedBody.workflow.draft.revision, 2); assert.ok(savedBody.validationIssues.some((issue) => issue.code === "missing_trigger"));
    const conflict = await request(port, tokens[0]!, `/auth/automation/workflows/${created.workflow.id}/draft?dealerId=${tenantIds[0]}`, { method: "PUT", body: JSON.stringify({ dealerId: tenantIds[0], name: draft.name, definition: draft, expectedRevision: 1 }) }); assert.equal(conflict.status, 409);
    const crossTenant = await request(port, tokens[1]!, `/auth/automation/workflows/${created.workflow.id}?dealerId=${tenantIds[0]}`); assert.equal(crossTenant.status, 403);
    const list = await request(port, tokens[0]!, `/auth/automation/workflows?dealerId=${tenantIds[0]}`); assert.equal(list.status, 200);
    const listBody = await list.json() as { workflows: Array<{ id: string; folderId: string | null; draftRevision: number; publishedRevision: number | null }> };
    assert.deepEqual(listBody.workflows.map((item) => [item.id, item.folderId, item.draftRevision, item.publishedRevision]), [[created.workflow.id, createdFolder.folder.id, 2, null]]);

    const switchCreate = await request(port, tokens[0]!, "/auth/automation/workflows", { method: "POST", body: JSON.stringify({ dealerId: tenantIds[0], name: "Switch control-node publish" }) });
    assert.equal(switchCreate.status, 201);
    const switchCreated = await switchCreate.json() as { workflow: { id: string } };
    const switchTriggerId = randomUUID(); const switchId = randomUUID(); const switchTagId = randomUUID();
    const manualCaseId = randomUUID(); const importCaseId = randomUUID(); const manualEndId = randomUUID(); const importEndId = randomUUID(); const defaultEndId = randomUUID();
    const switchDefinition = { schemaVersion: 1, name: "Switch control-node publish", nodes: [
      { id: switchTriggerId, type: "trigger.event", position: { x: 0, y: 0 }, config: { eventType: "contact.updated" } },
      { id: switchId, type: "condition.switch", position: { x: 300, y: 0 }, config: { field: "contact.source", cases: [{ id: manualCaseId, value: "manual" }, { id: importCaseId, value: "import" }] } },
      { id: switchTagId, type: "contact.update_field", position: { x: 600, y: 0 }, config: { field: "preferredLanguage", value: "en" } },
      { id: manualEndId, type: "flow.end", position: { x: 900, y: 0 }, config: { outcome: "complete" } },
      { id: importEndId, type: "flow.end", position: { x: 900, y: 180 }, config: { outcome: "complete" } },
      { id: defaultEndId, type: "flow.end", position: { x: 900, y: 360 }, config: { outcome: "complete" } },
    ], edges: [
      { id: randomUUID(), source: switchTriggerId, sourcePort: "next", target: switchId, targetPort: "in" },
      { id: randomUUID(), source: switchId, sourcePort: "case:" + manualCaseId, target: switchTagId, targetPort: "in" },
      { id: randomUUID(), source: switchTagId, sourcePort: "next", target: manualEndId, targetPort: "in" },
      { id: randomUUID(), source: switchId, sourcePort: "case:" + importCaseId, target: importEndId, targetPort: "in" },
      { id: randomUUID(), source: switchId, sourcePort: "default", target: defaultEndId, targetPort: "in" },
    ] };
    const switchDraft = await request(port, tokens[0]!, "/auth/automation/workflows/" + switchCreated.workflow.id + "/draft?dealerId=" + tenantIds[0], { method: "PUT", body: JSON.stringify({ dealerId: tenantIds[0], name: switchDefinition.name, definition: switchDefinition, expectedRevision: 1 }) });
    assert.equal(switchDraft.status, 200, "Switch with complete case/default routes and a CRM action saves");
    const switchPublish = await request(port, tokens[0]!, "/auth/automation/workflows/" + switchCreated.workflow.id + "/publish", { method: "POST", body: JSON.stringify({ dealerId: tenantIds[0], expectedRevision: 2 }) });
    assert.equal(switchPublish.status, 200, "condition.switch is recognized as a control node when publishing: " + await switchPublish.clone().text());
    const switchPublishedBody = await switchPublish.json() as { workflow: { published: { revision: number; definition: { nodes: Array<{ type: string }> } } } };
    assert.equal(switchPublishedBody.workflow.published.revision, 2);
    assert.ok(switchPublishedBody.workflow.published.definition.nodes.some((node) => node.type === "condition.switch"));

    const triggerId = randomUUID(); const actionId = randomUUID(); const endId = randomUUID(); const opportunityId = randomUUID();
    const executableDefinition = { schemaVersion: 1, name: "Oportunidad nueva a en proceso", nodes: [
      { id: triggerId, type: "trigger.event", position: { x: 0, y: 0 }, config: { eventType: "opportunity.created" } },
      { id: actionId, type: "opportunity.update_stage", position: { x: 300, y: 0 }, config: { stage: "working" } },
      { id: endId, type: "flow.end", position: { x: 600, y: 0 }, config: { outcome: "complete" } },
    ], edges: [
      { id: randomUUID(), source: triggerId, sourcePort: "next", target: actionId, targetPort: "in" },
      { id: randomUUID(), source: actionId, sourcePort: "next", target: endId, targetPort: "in" },
    ] };
    const savedExecutable = await request(port, tokens[0]!, `/auth/automation/workflows/${created.workflow.id}/draft?dealerId=${tenantIds[0]}`, { method: "PUT", body: JSON.stringify({ dealerId: tenantIds[0], name: executableDefinition.name, definition: executableDefinition, expectedRevision: 2 }) });
    assert.equal(savedExecutable.status, 200);
    const publish = await request(port, tokens[0]!, `/auth/automation/workflows/${created.workflow.id}/publish`, { method: "POST", body: JSON.stringify({ dealerId: tenantIds[0], expectedRevision: 3 }) });
    assert.equal(publish.status, 200);
    const publishBody = await publish.json() as { workflow: { draft: { revision: number }; published: { revision: number; definition: { name: string } } } };
    assert.equal(publishBody.workflow.published.revision, 3); assert.equal(publishBody.workflow.published.definition.name, executableDefinition.name);
    const crossTenantPublish = await request(port, tokens[1]!, `/auth/automation/workflows/${created.workflow.id}/publish`, { method: "POST", body: JSON.stringify({ dealerId: tenantIds[0], expectedRevision: 3 }) });
    assert.equal(crossTenantPublish.status, 403);

    await fixture.query("BEGIN"); await fixture.query("SET LOCAL ROLE bdc"); await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantIds[0]]);
    await fixture.query("INSERT INTO public.opportunities (id,tenant_id,title,contact_name,amount_cents,stage) VALUES ($1::uuid,$2::uuid,'CRM-05 local workflow','Lead sintético',125000,'new')", [opportunityId, tenantIds[0]]);
    await fixture.query("COMMIT");
    const worker = new AutomationEngineWorker(apiPool, 20); await worker.start();
    let execution: { status: string; step_status: string | null } | undefined;
    try {
      for (let attempt = 0; attempt < 80; attempt++) {
        execution = (await fixture.query<{ status: string; step_status: string | null }>(
          `SELECT r.status,s.status AS step_status FROM public.automation_runs r
             JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id
             LEFT JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id AND s.node_id=$3::uuid
            WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.entity_id=$4::uuid ORDER BY r.generation DESC LIMIT 1`,
          [tenantIds[0], created.workflow.id, actionId, opportunityId],
        )).rows[0];
        if (execution?.status === "succeeded") break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    } finally { await worker.stop(); }
    assert.deepEqual(execution, { status: "succeeded", step_status: "succeeded" });
    const opportunity = await fixture.query<{ stage: string }>("SELECT stage FROM public.opportunities WHERE tenant_id=$1::uuid AND id=$2::uuid", [tenantIds[0], opportunityId]);
    assert.equal(opportunity.rows[0]?.stage, "working");

    const retryOpportunityId = randomUUID();
    await fixture.query("BEGIN"); await fixture.query("SET LOCAL ROLE bdc"); await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantIds[0]]);
    await fixture.query("INSERT INTO public.opportunities (id,tenant_id,title,contact_name,amount_cents,stage) VALUES ($1::uuid,$2::uuid,'CRM-05 transient retry','Lead retry',125000,'new')", [retryOpportunityId, tenantIds[0]]);
    await fixture.query("COMMIT");


    await fixture.query("CREATE SEQUENCE IF NOT EXISTS public.crm05f_retry_fault_seq");
    await fixture.query("GRANT USAGE, SELECT ON SEQUENCE public.crm05f_retry_fault_seq TO bdc");
    await fixture.query("CREATE OR REPLACE FUNCTION public.crm05f_retry_fault() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.id::text=TG_ARGV[0] AND current_setting('app.automation_origin',true)='system' AND nextval('public.crm05f_retry_fault_seq')=1 THEN RAISE EXCEPTION 'CRM-05-F transient test failure'; END IF; RETURN NEW; END $$");
    await fixture.query("DROP TRIGGER IF EXISTS crm05f_retry_fault ON public.opportunities");
    await fixture.query("CREATE TRIGGER crm05f_retry_fault BEFORE UPDATE ON public.opportunities FOR EACH ROW EXECUTE FUNCTION public.crm05f_retry_fault('" + retryOpportunityId + "')");
    await fixture.query("SELECT setval('public.crm05f_retry_fault_seq',1,false)");
    try {
      const transientWorker = new AutomationEngineWorker(apiPool, 20); await transientWorker.start();
      let transientRun: { id: string; status: string; step_status: string | null; step_attempts: number } | undefined;
      try {
        for (let attempt = 0; attempt < 100; attempt++) {
          transientRun = (await fixture.query<{ id: string; status: string; step_status: string | null; step_attempts: number }>(
            "SELECT r.id::text AS id,r.status,s.status AS step_status,s.attempts AS step_attempts FROM public.automation_runs r JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id LEFT JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id AND s.node_id=$3::uuid WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.entity_id=$4::uuid AND s.node_id=$3::uuid ORDER BY r.created_at DESC LIMIT 1",
            [tenantIds[0], created.workflow.id, actionId, retryOpportunityId],
          )).rows[0];
          if (transientRun?.step_status === "failed") break;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      } finally { await transientWorker.stop(); }
      assert.equal(transientRun?.step_status, "failed", "the first stage update fails transiently");
      assert.equal((await fixture.query<{ stage: string }>("SELECT stage FROM public.opportunities WHERE tenant_id=$1::uuid AND id=$2::uuid", [tenantIds[0], retryOpportunityId])).rows[0]?.stage, "new");
      await fixture.query("UPDATE public.automation_runs SET status='failed',attempts=4,finished_at=now(),updated_at=now() WHERE tenant_id=$1::uuid AND id=$2::uuid", [tenantIds[0], transientRun!.id]);
      const transientRetry = await request(port, tokens[0]!, `/auth/automation/runs/${transientRun!.id}/retry`, { method: "POST", body: JSON.stringify({ dealerId: tenantIds[0] }) });
      assert.equal(transientRetry.status, 200);
      const recoveryWorker = new AutomationEngineWorker(apiPool, 20); await recoveryWorker.start();
      try {
        for (let attempt = 0; attempt < 100; attempt++) {
          transientRun = (await fixture.query<{ id: string; status: string; step_status: string | null; step_attempts: number }>(
            "SELECT r.id::text AS id,r.status,s.status AS step_status,s.attempts AS step_attempts FROM public.automation_runs r JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id LEFT JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id AND s.node_id=$3::uuid WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.entity_id=$4::uuid AND s.node_id=$3::uuid ORDER BY r.created_at DESC LIMIT 1",
            [tenantIds[0], created.workflow.id, actionId, retryOpportunityId],
          )).rows[0];
          if (transientRun?.status === "succeeded" && transientRun.step_attempts >= 2) break;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      } finally { await recoveryWorker.stop(); }
      const transientDiagnostic = (await fixture.query("SELECT r.status,r.current_node_id::text,r.last_error,s.status AS step_status,s.attempts AS step_attempts,s.error_message FROM public.automation_runs r LEFT JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id AND s.node_id=$3::uuid WHERE r.tenant_id=$1::uuid AND r.id=$2::uuid", [tenantIds[0], transientRun!.id, actionId])).rows[0];
      assert.equal(transientRun?.status, "succeeded", JSON.stringify({ transientRun, transientDiagnostic }));
      assert.equal(transientRun?.step_status, "succeeded");
      assert.ok((transientRun?.step_attempts ?? 0) >= 2);
      assert.equal((await fixture.query<{ stage: string }>("SELECT stage FROM public.opportunities WHERE tenant_id=$1::uuid AND id=$2::uuid", [tenantIds[0], retryOpportunityId])).rows[0]?.stage, "working");
      const recoveredStageAudit = await fixture.query<{ total: number }>("SELECT COUNT(*)::int AS total FROM public.admin_audit_events WHERE target_tenant_id=$1::uuid AND entity_id::text=$2::text AND action='opportunity.stage_changed_by_automation'", [tenantIds[0], retryOpportunityId]);
      assert.equal(recoveredStageAudit.rows[0]?.total, 1);
    } finally {
      await fixture.query("DROP TRIGGER IF EXISTS crm05f_retry_fault ON public.opportunities");
      await fixture.query("DROP FUNCTION IF EXISTS public.crm05f_retry_fault()");
      await fixture.query("DROP SEQUENCE IF EXISTS public.crm05f_retry_fault_seq");
    }
    const duplicateStageEventId = randomUUID();
    await fixture.query("BEGIN"); await fixture.query("SET LOCAL ROLE bdc"); await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantIds[0]]);
    await fixture.query(
      "INSERT INTO public.automation_event_outbox (id,tenant_id,event_type,origin,actor_type,actor_id,entity_type,entity_id,payload) VALUES ($1::uuid,$2::uuid,'opportunity.created','crm','user','crm05f-stage-idempotency-e2e','opportunity',$3::uuid,jsonb_build_object('stage','new'))",
      [duplicateStageEventId, tenantIds[0], opportunityId],
    );
    await fixture.query("COMMIT");
    const duplicateStageWorker = new AutomationEngineWorker(apiPool, 20); await duplicateStageWorker.start();
    let duplicateStageResults: { total: number; changed: number } | undefined;
    try {
      for (let attempt = 0; attempt < 100; attempt++) {
        duplicateStageResults = (await fixture.query<{ total: number; changed: number }>(
          "SELECT COUNT(*)::int AS total,COUNT(*) FILTER (WHERE s.output_snapshot->>'changed'='true')::int AS changed FROM public.automation_runs r JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.entity_id=$3::uuid AND e.event_type='opportunity.created' AND s.node_id=$4::uuid AND s.status='succeeded'",
          [tenantIds[0], created.workflow.id, opportunityId, actionId],
        )).rows[0];
        if (duplicateStageResults?.total === 2) break;
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
    } finally { await duplicateStageWorker.stop(); }
    assert.deepEqual(duplicateStageResults, { total: 2, changed: 1 }, "repeated stage actions change and audit the opportunity once");
    const stageAudit = await fixture.query<{ total: number }>("SELECT COUNT(*)::int AS total FROM public.admin_audit_events WHERE target_tenant_id=$1::uuid AND entity_id::text=$2::text AND action='opportunity.stage_changed_by_automation'", [tenantIds[0], opportunityId]);
    assert.equal(stageAudit.rows[0]?.total, 1);
    const contactId = randomUUID(); const tagTriggerId = randomUUID(); const tagActionId = randomUUID(); const tagEndId = randomUUID();
    const tagDefinition = { schemaVersion: 1, name: "Contacto nuevo con etiqueta", nodes: [
      { id: tagTriggerId, type: "trigger.event", position: { x: 0, y: 0 }, config: { eventType: "contact.created" } },
      { id: tagActionId, type: "contact.manage_tag", position: { x: 300, y: 0 }, config: { action: "add", tag: "seguimiento" } },
      { id: tagEndId, type: "flow.end", position: { x: 600, y: 0 }, config: { outcome: "complete" } },
    ], edges: [
      { id: randomUUID(), source: tagTriggerId, sourcePort: "next", target: tagActionId, targetPort: "in" },
      { id: randomUUID(), source: tagActionId, sourcePort: "next", target: tagEndId, targetPort: "in" },
    ] };
    const saveTagDraft = await request(port, tokens[0]!, `/auth/automation/workflows/${created.workflow.id}/draft?dealerId=${tenantIds[0]}`, { method: "PUT", body: JSON.stringify({ dealerId: tenantIds[0], name: tagDefinition.name, definition: tagDefinition, expectedRevision: 3 }) });
    assert.equal(saveTagDraft.status, 200);
    const publishTag = await request(port, tokens[0]!, `/auth/automation/workflows/${created.workflow.id}/publish`, { method: "POST", body: JSON.stringify({ dealerId: tenantIds[0], expectedRevision: 4 }) });
    assert.equal(publishTag.status, 200);
    await fixture.query("BEGIN"); await fixture.query("SET LOCAL ROLE bdc"); await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantIds[0]]);
    await fixture.query("INSERT INTO public.contacts (id,tenant_id,provider_contact_id,display_name) VALUES ($1::uuid,$2::uuid,$3,'CRM-05 tag test')", [contactId, tenantIds[0], `manual:${randomUUID()}`]);
    await fixture.query("COMMIT");
    const tagWorker = new AutomationEngineWorker(apiPool, 20); await tagWorker.start();
    let tagExecution: { status: string; step_status: string | null } | undefined;
    try {
      for (let attempt = 0; attempt < 80; attempt++) {
        tagExecution = (await fixture.query<{ status: string; step_status: string | null }>(
          `SELECT r.status,s.status AS step_status FROM public.automation_runs r
             JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id
             LEFT JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id AND s.node_id=$3::uuid
            WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.entity_id=$4::uuid ORDER BY r.generation DESC LIMIT 1`,
          [tenantIds[0], created.workflow.id, tagActionId, contactId],
        )).rows[0];
        if (tagExecution?.status === "succeeded") break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    } finally { await tagWorker.stop(); }
    assert.deepEqual(tagExecution, { status: "succeeded", step_status: "succeeded" });
    const taggedContact = await fixture.query<{ tags: string[] }>("SELECT tags FROM public.contacts WHERE tenant_id=$1::uuid AND id=$2::uuid", [tenantIds[0], contactId]);
    assert.deepEqual(taggedContact.rows[0]?.tags, ["seguimiento"]);
    const duplicateTagEventId = randomUUID();
    await fixture.query("BEGIN"); await fixture.query("SET LOCAL ROLE bdc"); await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantIds[0]]);
    await fixture.query(
      "INSERT INTO public.automation_event_outbox (id,tenant_id,event_type,origin,actor_type,actor_id,entity_type,entity_id,payload) VALUES ($1::uuid,$2::uuid,'contact.created','crm','user','crm05f-tag-idempotency-e2e','contact',$3::uuid,jsonb_build_object('source','manual'))",
      [duplicateTagEventId, tenantIds[0], contactId],
    );
    await fixture.query("COMMIT");
    const duplicateTagWorker = new AutomationEngineWorker(apiPool, 20); await duplicateTagWorker.start();
    let duplicateTagResults: { total: number; changed: number } | undefined;
    try {
      for (let attempt = 0; attempt < 100; attempt++) {
        duplicateTagResults = (await fixture.query<{ total: number; changed: number }>(
          "SELECT COUNT(*)::int AS total,COUNT(*) FILTER (WHERE s.output_snapshot->>'changed'='true')::int AS changed FROM public.automation_runs r JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.entity_id=$3::uuid AND e.event_type='contact.created' AND s.node_id=$4::uuid AND s.status='succeeded'",
          [tenantIds[0], created.workflow.id, contactId, tagActionId],
        )).rows[0];
        if (duplicateTagResults?.total === 2) break;
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
    } finally { await duplicateTagWorker.stop(); }
    assert.deepEqual(duplicateTagResults, { total: 2, changed: 1 }, "repeated tag actions change and audit the contact once");
    const tagAudit = await fixture.query<{ total: number }>("SELECT COUNT(*)::int AS total FROM public.admin_audit_events WHERE target_tenant_id=$1::uuid AND entity_id::text=$2::text AND action='contact.tag_added_by_automation'", [tenantIds[0], contactId]);
    assert.equal(tagAudit.rows[0]?.total, 1);    const otherTenantContact = await fixture.query("SELECT 1 FROM public.contacts WHERE tenant_id=$1::uuid AND id=$2::uuid", [tenantIds[1], contactId]);
    assert.equal(otherTenantContact.rowCount, 0);

    const removeDefinition = { ...tagDefinition, name: "Quitar etiqueta al editar contacto", nodes: tagDefinition.nodes.map((node) =>
      node.id === tagTriggerId ? { ...node, config: { eventType: "contact.updated" } }
        : node.id === tagActionId ? { ...node, config: { action: "remove", tag: "seguimiento" } } : node) };
    const saveRemoveDraft = await request(port, tokens[0]!, `/auth/automation/workflows/${created.workflow.id}/draft?dealerId=${tenantIds[0]}`, { method: "PUT", body: JSON.stringify({ dealerId: tenantIds[0], name: removeDefinition.name, definition: removeDefinition, expectedRevision: 4 }) });
    assert.equal(saveRemoveDraft.status, 200);
    const publishRemove = await request(port, tokens[0]!, `/auth/automation/workflows/${created.workflow.id}/publish`, { method: "POST", body: JSON.stringify({ dealerId: tenantIds[0], expectedRevision: 5 }) });
    assert.equal(publishRemove.status, 200);
    await fixture.query("BEGIN"); await fixture.query("SET LOCAL ROLE bdc"); await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantIds[0]]);
    await fixture.query("UPDATE public.contacts SET display_name='CRM-05 tag test updated' WHERE tenant_id=$1::uuid AND id=$2::uuid", [tenantIds[0], contactId]);
    await fixture.query("COMMIT");
    const removeWorker = new AutomationEngineWorker(apiPool, 20); await removeWorker.start();
    let removeExecution: { status: string; step_status: string | null } | undefined;
    try {
      for (let attempt = 0; attempt < 80; attempt++) {
        removeExecution = (await fixture.query<{ status: string; step_status: string | null }>(
          `SELECT r.status,s.status AS step_status FROM public.automation_runs r
             JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id
             LEFT JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id AND s.node_id=$3::uuid
            WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.entity_id=$4::uuid AND e.event_type='contact.updated' ORDER BY r.generation DESC LIMIT 1`,
          [tenantIds[0], created.workflow.id, tagActionId, contactId],
        )).rows[0];
        if (removeExecution?.status === "succeeded") break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    } finally { await removeWorker.stop(); }
    assert.deepEqual(removeExecution, { status: "succeeded", step_status: "succeeded" });
    const untaggedContact = await fixture.query<{ tags: string[] }>("SELECT tags FROM public.contacts WHERE tenant_id=$1::uuid AND id=$2::uuid", [tenantIds[0], contactId]);
    assert.deepEqual(untaggedContact.rows[0]?.tags, []);

    const fieldTriggerId = randomUUID(); const fieldActionId = randomUUID(); const fieldEndId = randomUUID();
    const fieldDefinition = { schemaVersion: 1, name: "Definir idioma de contacto", nodes: [
      { id: fieldTriggerId, type: "trigger.event", position: { x: 0, y: 0 }, config: { eventType: "contact.updated" } },
      { id: fieldActionId, type: "contact.update_field", position: { x: 300, y: 0 }, config: { field: "preferredLanguage", value: "es" } },
      { id: fieldEndId, type: "flow.end", position: { x: 600, y: 0 }, config: { outcome: "complete" } },
    ], edges: [
      { id: randomUUID(), source: fieldTriggerId, sourcePort: "next", target: fieldActionId, targetPort: "in" },
      { id: randomUUID(), source: fieldActionId, sourcePort: "next", target: fieldEndId, targetPort: "in" },
    ] };
    const saveFieldDraft = await request(port, tokens[0]!, `/auth/automation/workflows/${created.workflow.id}/draft?dealerId=${tenantIds[0]}`, { method: "PUT", body: JSON.stringify({ dealerId: tenantIds[0], name: fieldDefinition.name, definition: fieldDefinition, expectedRevision: 5 }) });
    assert.equal(saveFieldDraft.status, 200);
    const publishField = await request(port, tokens[0]!, `/auth/automation/workflows/${created.workflow.id}/publish`, { method: "POST", body: JSON.stringify({ dealerId: tenantIds[0], expectedRevision: 6 }) });
    assert.equal(publishField.status, 200);
    await fixture.query("BEGIN"); await fixture.query("SET LOCAL ROLE bdc"); await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantIds[0]]);
    await fixture.query("UPDATE public.contacts SET preferred_language='en' WHERE tenant_id=$1::uuid AND id=$2::uuid", [tenantIds[0], contactId]);
    await fixture.query("COMMIT");
    const fieldWorker = new AutomationEngineWorker(apiPool, 20); await fieldWorker.start();
    let fieldResults: { total: number; changed: number } | undefined;
    try {
      for (let attempt = 0; attempt < 80; attempt++) {
        fieldResults = (await fixture.query<{ total: number; changed: number }>(
          `SELECT COUNT(*)::int AS total,COUNT(*) FILTER (WHERE s.output_snapshot->>'changed'='true')::int AS changed
             FROM public.automation_runs r JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id
             JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id
            WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.entity_id=$3::uuid AND e.event_type='contact.updated'
              AND s.node_id=$4::uuid AND s.status='succeeded'`,
          [tenantIds[0], created.workflow.id, contactId, fieldActionId],
        )).rows[0];
        if (fieldResults?.total && fieldResults.changed === 1) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    } finally { await fieldWorker.stop(); }
    assert.deepEqual(fieldResults, { total: 1, changed: 1 });
    const replayEventId = randomUUID();
    await fixture.query("BEGIN"); await fixture.query("SET LOCAL ROLE bdc"); await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantIds[0]]);
    await fixture.query(
      `INSERT INTO public.automation_event_outbox (id,tenant_id,event_type,origin,actor_type,actor_id,entity_type,entity_id,payload)
       VALUES ($1::uuid,$2::uuid,'contact.updated','crm','user','crm05f-idempotency-e2e','contact',$3::uuid,'{\"changedFields\":[\"preferredLanguage\"]}'::jsonb)`,
      [replayEventId, tenantIds[0], contactId],
    );
    await fixture.query("COMMIT");
    const replayWorker = new AutomationEngineWorker(apiPool, 20); await replayWorker.start();
    try {
      for (let attempt = 0; attempt < 80; attempt++) {
        fieldResults = (await fixture.query<{ total: number; changed: number }>(
          `SELECT COUNT(*)::int AS total,COUNT(*) FILTER (WHERE s.output_snapshot->>'changed'='true')::int AS changed
             FROM public.automation_runs r JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id
             JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id
            WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.entity_id=$3::uuid AND e.event_type='contact.updated'
              AND s.node_id=$4::uuid AND s.status='succeeded'`,
          [tenantIds[0], created.workflow.id, contactId, fieldActionId],
        )).rows[0];
        if (fieldResults?.total === 2) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    } finally { await replayWorker.stop(); }
    const fieldRunDiagnostics = await fixture.query("SELECT e.id::text AS event_id,e.origin,e.created_at,r.id::text AS run_id,r.status,s.output_snapshot AS step_output FROM public.automation_event_outbox e LEFT JOIN public.automation_runs r ON r.tenant_id=e.tenant_id AND r.event_id=e.id AND r.workflow_id=$2::uuid LEFT JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id AND s.node_id=$4::uuid WHERE e.tenant_id=$1::uuid AND e.entity_id=$3::uuid AND e.event_type=$5 ORDER BY e.created_at,e.id",[tenantIds[0],created.workflow.id,contactId,fieldActionId,"contact.updated"]);
    assert.deepEqual(fieldResults, { total: 2, changed: 1 }, JSON.stringify(fieldRunDiagnostics.rows));
    const updatedField = await fixture.query<{ preferred_language: string }>("SELECT preferred_language FROM public.contacts WHERE tenant_id=$1::uuid AND id=$2::uuid", [tenantIds[0], contactId]);
    assert.equal(updatedField.rows[0]?.preferred_language, "es");
    const fieldAudit = await fixture.query<{ total: number }>("SELECT COUNT(*)::int AS total FROM public.admin_audit_events WHERE target_tenant_id=$1::uuid AND entity_id::text=$2::text AND action='contact.field_updated_by_automation'", [tenantIds[0], contactId]);
    assert.equal(fieldAudit.rows[0]?.total, 1);

    const conversationId = randomUUID(); const assignTriggerId = randomUUID(); const assignActionId = randomUUID(); const assignEndId = randomUUID();
    const assignmentDefinition = { schemaVersion: 1, name: "Asignar conversación", nodes: [
      { id: assignTriggerId, type: "trigger.event", position: { x: 0, y: 0 }, config: { eventType: "conversation.assigned" } },
      { id: assignActionId, type: "conversation.assign", position: { x: 300, y: 0 }, config: { assignedUserId: userIds[0] } },
      { id: assignEndId, type: "flow.end", position: { x: 600, y: 0 }, config: { outcome: "complete" } },
    ], edges: [
      { id: randomUUID(), source: assignTriggerId, sourcePort: "next", target: assignActionId, targetPort: "in" },
      { id: randomUUID(), source: assignActionId, sourcePort: "next", target: assignEndId, targetPort: "in" },
    ] };
    const invalidAssignmentDefinition = { ...assignmentDefinition, nodes: assignmentDefinition.nodes.map((node) => node.id === assignActionId ? { ...node, config: { assignedUserId: userIds[1] } } : node) };
    const saveInvalidAssignmentDraft = await request(port, tokens[0]!, `/auth/automation/workflows/${created.workflow.id}/draft?dealerId=${tenantIds[0]}`, { method: "PUT", body: JSON.stringify({ dealerId: tenantIds[0], name: invalidAssignmentDefinition.name, definition: invalidAssignmentDefinition, expectedRevision: 6 }) });
    assert.equal(saveInvalidAssignmentDraft.status, 200);
    const invalidAssignmentPublish = await request(port, tokens[0]!, `/auth/automation/workflows/${created.workflow.id}/publish`, { method: "POST", body: JSON.stringify({ dealerId: tenantIds[0], expectedRevision: 7 }) });
    assert.equal(invalidAssignmentPublish.status, 400, "a user from another dealer cannot be assigned by a workflow");
    const saveAssignmentDraft = await request(port, tokens[0]!, `/auth/automation/workflows/${created.workflow.id}/draft?dealerId=${tenantIds[0]}`, { method: "PUT", body: JSON.stringify({ dealerId: tenantIds[0], name: assignmentDefinition.name, definition: assignmentDefinition, expectedRevision: 7 }) });
    assert.equal(saveAssignmentDraft.status, 200);
    const publishAssignment = await request(port, tokens[0]!, `/auth/automation/workflows/${created.workflow.id}/publish`, { method: "POST", body: JSON.stringify({ dealerId: tenantIds[0], expectedRevision: 8 }) });
    assert.equal(publishAssignment.status, 200);
    await fixture.query("BEGIN"); await fixture.query("SET LOCAL ROLE bdc"); await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantIds[0]]);
    await fixture.query("INSERT INTO public.conversations (id,tenant_id,contact_id,provider_conversation_id,channel,state) VALUES ($1::uuid,$2::uuid,$3::uuid,$4,'messenger','open')", [conversationId, tenantIds[0], contactId, `crm05f:${randomUUID()}`]);
    await fixture.query(
      `INSERT INTO public.automation_event_outbox (id,tenant_id,event_type,origin,actor_type,actor_id,entity_type,entity_id,payload)
       VALUES ($1::uuid,$2::uuid,'conversation.assigned','crm','user','crm05f-assign-e2e','conversation',$3::uuid,jsonb_build_object('contactId',$4::uuid,'previousAssigneeId',NULL,'assigneeId',NULL))`,
      [randomUUID(), tenantIds[0], conversationId, contactId],
    );
    await fixture.query("COMMIT");
    const assignmentWorker = new AutomationEngineWorker(apiPool, 20); await assignmentWorker.start();
    let assignmentResults: { total: number; changed: number } | undefined;
    try {
      for (let attempt = 0; attempt < 100; attempt++) {
        assignmentResults = (await fixture.query<{ total: number; changed: number }>(
          `SELECT COUNT(*)::int AS total,COUNT(*) FILTER (WHERE s.output_snapshot->>'changed'='true')::int AS changed
             FROM public.automation_runs r JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id
             JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id
            WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.entity_id=$3::uuid
              AND e.event_type='conversation.assigned' AND s.node_id=$4::uuid AND s.status='succeeded'`,
          [tenantIds[0], created.workflow.id, conversationId, assignActionId],
        )).rows[0];
        if (assignmentResults?.total === 2 && assignmentResults.changed === 1) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    } finally { await assignmentWorker.stop(); }
    const assignmentDiagnostics = await fixture.query("SELECT r.status,r.last_error,e.status AS event_status,e.event_type,s.status AS step_status,s.error_message AS step_error FROM public.automation_runs r JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id LEFT JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.entity_id=$3::uuid", [tenantIds[0], created.workflow.id, conversationId]);
    assert.deepEqual(assignmentResults, { total: 2, changed: 1 }, `the assignment event raised by the action is idempotent; runs=${JSON.stringify(assignmentDiagnostics.rows)}`);
    const assignedConversation = await fixture.query<{ assigned_user_id: string }>("SELECT assigned_user_id::text FROM public.conversations WHERE tenant_id=$1::uuid AND id=$2::uuid", [tenantIds[0], conversationId]);
    assert.equal(assignedConversation.rows[0]?.assigned_user_id, userIds[0]);
    const assignmentAudit = await fixture.query<{ total: number }>("SELECT COUNT(*)::int AS total FROM public.admin_audit_events WHERE target_tenant_id=$1::uuid AND entity_id::text=$2::text AND action='conversation.assigned_by_automation'", [tenantIds[0], conversationId]);
    assert.equal(assignmentAudit.rows[0]?.total, 1);

    const oppAssignTriggerId = randomUUID(); const oppAssignActionId = randomUUID(); const oppAssignEndId = randomUUID();
    const opportunityAssignment = { schemaVersion: 1, name: "Asignar oportunidad", nodes: [
      { id: oppAssignTriggerId, type: "trigger.event", position: { x: 0, y: 0 }, config: { eventType: "opportunity.assigned" } },
      { id: oppAssignActionId, type: "opportunity.assign", position: { x: 300, y: 0 }, config: { assignedUserId: userIds[0] } },
      { id: oppAssignEndId, type: "flow.end", position: { x: 600, y: 0 }, config: { outcome: "complete" } },
    ], edges: [
      { id: randomUUID(), source: oppAssignTriggerId, sourcePort: "next", target: oppAssignActionId, targetPort: "in" },
      { id: randomUUID(), source: oppAssignActionId, sourcePort: "next", target: oppAssignEndId, targetPort: "in" },
    ] };
    const invalidOpportunityAssignment = { ...opportunityAssignment, nodes: opportunityAssignment.nodes.map((node) => node.id === oppAssignActionId ? { ...node, config: { assignedUserId: userIds[1] } } : node) };
    const saveInvalidOpportunityAssignment = await request(port, tokens[0]!, `/auth/automation/workflows/${created.workflow.id}/draft?dealerId=${tenantIds[0]}`, { method: "PUT", body: JSON.stringify({ dealerId: tenantIds[0], name: invalidOpportunityAssignment.name, definition: invalidOpportunityAssignment, expectedRevision: 8 }) });
    assert.equal(saveInvalidOpportunityAssignment.status, 200);
    const publishInvalidOpportunityAssignment = await request(port, tokens[0]!, `/auth/automation/workflows/${created.workflow.id}/publish`, { method: "POST", body: JSON.stringify({ dealerId: tenantIds[0], expectedRevision: 9 }) });
    assert.equal(publishInvalidOpportunityAssignment.status, 400, "a user from another dealer cannot be assigned to an opportunity");
    const saveOpportunityAssignment = await request(port, tokens[0]!, `/auth/automation/workflows/${created.workflow.id}/draft?dealerId=${tenantIds[0]}`, { method: "PUT", body: JSON.stringify({ dealerId: tenantIds[0], name: opportunityAssignment.name, definition: opportunityAssignment, expectedRevision: 9 }) });
    assert.equal(saveOpportunityAssignment.status, 200);
    const publishOpportunityAssignment = await request(port, tokens[0]!, `/auth/automation/workflows/${created.workflow.id}/publish`, { method: "POST", body: JSON.stringify({ dealerId: tenantIds[0], expectedRevision: 10 }) });
    assert.equal(publishOpportunityAssignment.status, 200);
    await fixture.query("BEGIN"); await fixture.query("SET LOCAL ROLE bdc"); await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantIds[0]]);
    await fixture.query(
      `INSERT INTO public.automation_event_outbox (id,tenant_id,event_type,origin,actor_type,actor_id,entity_type,entity_id,payload)
       VALUES ($1::uuid,$2::uuid,'opportunity.assigned','crm','user','crm05f-opp-assign-e2e','opportunity',$3::uuid,jsonb_build_object('previousAssigneeId',NULL,'assigneeId',NULL))`,
      [randomUUID(), tenantIds[0], opportunityId],
    );
    await fixture.query("COMMIT");
    const opportunityAssignmentWorker = new AutomationEngineWorker(apiPool, 20); await opportunityAssignmentWorker.start();
    let opportunityAssignmentResults: { total: number; changed: number } | undefined;
    try {
      for (let attempt = 0; attempt < 100; attempt++) {
        opportunityAssignmentResults = (await fixture.query<{ total: number; changed: number }>(
          `SELECT COUNT(*)::int AS total,COUNT(*) FILTER (WHERE s.output_snapshot->>'changed'='true')::int AS changed
             FROM public.automation_runs r JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id
             JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id
            WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.entity_id=$3::uuid
              AND e.event_type='opportunity.assigned' AND s.node_id=$4::uuid AND s.status='succeeded'`,
          [tenantIds[0], created.workflow.id, opportunityId, oppAssignActionId],
        )).rows[0];
        if (opportunityAssignmentResults?.total === 2 && opportunityAssignmentResults.changed === 1) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    } finally { await opportunityAssignmentWorker.stop(); }
    assert.deepEqual(opportunityAssignmentResults, { total: 2, changed: 1 }, "the opportunity assignment event raised by the action is idempotent");
    const assignedOpportunity = await fixture.query<{ assigned_user_id: string }>("SELECT assigned_user_id::text FROM public.opportunities WHERE tenant_id=$1::uuid AND id=$2::uuid", [tenantIds[0], opportunityId]);
    assert.equal(assignedOpportunity.rows[0]?.assigned_user_id, userIds[0]);
    const opportunityAssignmentAudit = await fixture.query<{ total: number }>("SELECT COUNT(*)::int AS total FROM public.admin_audit_events WHERE target_tenant_id=$1::uuid AND entity_id::text=$2::text AND action='opportunity.assigned_by_automation'", [tenantIds[0], opportunityId]);
    assert.equal(opportunityAssignmentAudit.rows[0]?.total, 1);

    const appointmentId = randomUUID(); const appointmentTriggerId = randomUUID(); const appointmentActionId = randomUUID(); const appointmentEndId = randomUUID();
    const appointmentDefinition = { schemaVersion: 1, name: "Confirmar cita", nodes: [
      { id: appointmentTriggerId, type: "trigger.event", position: { x: 0, y: 0 }, config: { eventType: "appointment.status_changed" } },
      { id: appointmentActionId, type: "appointment.update_status", position: { x: 300, y: 0 }, config: { status: "confirmed" } },
      { id: appointmentEndId, type: "flow.end", position: { x: 600, y: 0 }, config: { outcome: "complete" } },
    ], edges: [
      { id: randomUUID(), source: appointmentTriggerId, sourcePort: "next", target: appointmentActionId, targetPort: "in" },
      { id: randomUUID(), source: appointmentActionId, sourcePort: "next", target: appointmentEndId, targetPort: "in" },
    ] };
    const saveAppointmentDraft = await request(port, tokens[0]!, `/auth/automation/workflows/${created.workflow.id}/draft?dealerId=${tenantIds[0]}`, { method: "PUT", body: JSON.stringify({ dealerId: tenantIds[0], name: appointmentDefinition.name, definition: appointmentDefinition, expectedRevision: 10 }) });
    assert.equal(saveAppointmentDraft.status, 200);
    const publishAppointment = await request(port, tokens[0]!, `/auth/automation/workflows/${created.workflow.id}/publish`, { method: "POST", body: JSON.stringify({ dealerId: tenantIds[0], expectedRevision: 11 }) });
    assert.equal(publishAppointment.status, 200);
    await fixture.query("BEGIN"); await fixture.query("SET LOCAL ROLE bdc"); await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantIds[0]]);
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
    const appointmentStatusWorker = new AutomationEngineWorker(apiPool, 20); await appointmentStatusWorker.start();
    let appointmentResults: { total: number; changed: number } | undefined;
    try {
      for (let attempt = 0; attempt < 100; attempt++) {
        appointmentResults = (await fixture.query<{ total: number; changed: number }>(
          `SELECT COUNT(*)::int AS total,COUNT(*) FILTER (WHERE s.output_snapshot->>'changed'='true')::int AS changed
             FROM public.automation_runs r JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id
             JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id
            WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.entity_id=$3::uuid
              AND e.event_type='appointment.status_changed' AND s.node_id=$4::uuid AND s.status='succeeded'`,
          [tenantIds[0], created.workflow.id, appointmentId, appointmentActionId],
        )).rows[0];
        if (appointmentResults?.total === 2 && appointmentResults.changed === 1) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    } finally { await appointmentStatusWorker.stop(); }
    assert.deepEqual(appointmentResults, { total: 2, changed: 1 }, "the status event raised by the action is idempotent");
    const updatedAppointment = await fixture.query<{ status: string }>("SELECT status FROM public.appointments WHERE tenant_id=$1::uuid AND id=$2::uuid", [tenantIds[0], appointmentId]);
    assert.equal(updatedAppointment.rows[0]?.status, "confirmed");
    const appointmentAudit = await fixture.query<{ total: number }>("SELECT COUNT(*)::int AS total FROM public.admin_audit_events WHERE target_tenant_id=$1::uuid AND entity_id::text=$2::text AND action='appointment.status_updated_by_automation'", [tenantIds[0], appointmentId]);
    assert.equal(appointmentAudit.rows[0]?.total, 1);

    const foreignAppointmentId = randomUUID(); const foreignAppointmentEventId = randomUUID();
    await fixture.query("BEGIN"); await fixture.query("SET LOCAL ROLE bdc"); await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantIds[1]]);
    await fixture.query(
      "INSERT INTO public.appointments (id,tenant_id,title,starts_at,ends_at,status) VALUES ($1::uuid,$2::uuid,'Foreign appointment isolation E2E',now()+interval '1 hour',now()+interval '2 hours','scheduled')",
      [foreignAppointmentId, tenantIds[1]],
    );
    await fixture.query("COMMIT");
    await fixture.query("BEGIN"); await fixture.query("SET LOCAL ROLE bdc"); await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantIds[0]]);
    await fixture.query(
      `INSERT INTO public.automation_event_outbox (id,tenant_id,event_type,origin,actor_type,actor_id,entity_type,entity_id,payload)
       VALUES ($1::uuid,$2::uuid,'appointment.status_changed','crm','user','crm05f-appointment-isolation-e2e','appointment',$3::uuid,jsonb_build_object('previousStatus','scheduled','status','confirmed'))`,
      [foreignAppointmentEventId, tenantIds[0], foreignAppointmentId],
    );
    await fixture.query("COMMIT");
    const appointmentIsolationWorker = new AutomationEngineWorker(apiPool, 20); await appointmentIsolationWorker.start();
    let foreignAppointmentRun: { status: string; step_status: string | null; attempts: number } | undefined;
    try {
      for (let attempt = 0; attempt < 100; attempt++) {
        foreignAppointmentRun = (await fixture.query<{ status: string; step_status: string | null; attempts: number }>(
          `SELECT r.status,s.status AS step_status,r.attempts
             FROM public.automation_runs r JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id
             LEFT JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id AND s.node_id=$3::uuid
            WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.id=$4::uuid`,
          [tenantIds[0], created.workflow.id, appointmentActionId, foreignAppointmentEventId],
        )).rows[0];
        if (foreignAppointmentRun?.step_status === "failed") break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    } finally { await appointmentIsolationWorker.stop(); }
    assert.equal(foreignAppointmentRun?.step_status, "failed", "the appointment action refuses a foreign-dealer appointment");
    assert.ok((foreignAppointmentRun?.attempts ?? 0) >= 1);
    const foreignAppointment = await fixture.query<{ status: string }>("SELECT status FROM public.appointments WHERE tenant_id=$1::uuid AND id=$2::uuid", [tenantIds[1], foreignAppointmentId]);
    assert.equal(foreignAppointment.rows[0]?.status, "scheduled", "a workflow from another dealer cannot mutate the appointment");
    const foreignAppointmentAudit = await fixture.query<{ total: number }>("SELECT COUNT(*)::int AS total FROM public.admin_audit_events WHERE target_tenant_id=$1::uuid AND entity_id::text=$2::text AND action='appointment.status_updated_by_automation'", [tenantIds[0], foreignAppointmentId]);
    assert.equal(foreignAppointmentAudit.rows[0]?.total, 0);

    const foreignContactId = randomUUID(); const foreignOpportunityId = randomUUID(); const foreignConversationId = randomUUID();
    await fixture.query("BEGIN"); await fixture.query("SET LOCAL ROLE bdc"); await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantIds[1]]);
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
      const triggerId = randomUUID(); const actionId = randomUUID(); const endId = randomUUID(); const foreignEventId = randomUUID();
      const definition = { schemaVersion: 1, name: input.name, nodes: [
        { id: triggerId, type: "trigger.event", position: { x: 0, y: 0 }, config: { eventType: input.eventType } },
        { id: actionId, type: input.actionType, position: { x: 300, y: 0 }, config: input.config },
        { id: endId, type: "flow.end", position: { x: 600, y: 0 }, config: { outcome: "complete" } },
      ], edges: [
        { id: randomUUID(), source: triggerId, sourcePort: "next", target: actionId, targetPort: "in" },
        { id: randomUUID(), source: actionId, sourcePort: "next", target: endId, targetPort: "in" },
      ] };
      const save = await request(port, tokens[0]!, `/auth/automation/workflows/${created.workflow.id}/draft?dealerId=${tenantIds[0]}`, {
        method: "PUT", body: JSON.stringify({ dealerId: tenantIds[0], name: definition.name, definition, expectedRevision: workflowRevision }),
      });
      assert.equal(save.status, 200, `save ${input.name}`);
      workflowRevision += 1;
      const publish = await request(port, tokens[0]!, `/auth/automation/workflows/${created.workflow.id}/publish`, {
        method: "POST", body: JSON.stringify({ dealerId: tenantIds[0], expectedRevision: workflowRevision }),
      });
      assert.equal(publish.status, 200, `publish ${input.name}`);
      await fixture.query("BEGIN"); await fixture.query("SET LOCAL ROLE bdc"); await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantIds[0]]);
      await fixture.query(
        `INSERT INTO public.automation_event_outbox (id,tenant_id,event_type,origin,actor_type,actor_id,entity_type,entity_id,payload)
         VALUES ($1::uuid,$2::uuid,$3,'crm','user','crm05f-foreign-action-e2e',$4,$5::uuid,$6::jsonb)`,
        [foreignEventId, tenantIds[0], input.eventType, input.entityType, input.entityId, JSON.stringify(input.payload)],
      );
      await fixture.query("COMMIT");
      const workerForAction = new AutomationEngineWorker(apiPool, 20); await workerForAction.start();
      let result: { run_id: string; status: string; step_status: string | null; attempts: number; step_attempts: number } | undefined;
      try {
        for (let attempt = 0; attempt < 100; attempt++) {
          result = (await fixture.query<{ run_id: string; status: string; step_status: string | null; attempts: number; step_attempts: number }>(
            `SELECT r.id::text AS run_id,r.status,s.status AS step_status,r.attempts,s.attempts AS step_attempts
               FROM public.automation_runs r JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id
               LEFT JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id AND s.node_id=$3::uuid
              WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.id=$4::uuid`,
            [tenantIds[0], created.workflow.id, actionId, foreignEventId],
          )).rows[0];
          if (result?.step_status === "failed") break;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      } finally { await workerForAction.stop(); }
      assert.equal(result?.step_status, "failed", `${input.actionType} must reject a foreign ${input.entityType}`);
      assert.ok((result?.attempts ?? 0) >= 1);

      await fixture.query(
        "UPDATE public.automation_runs SET status='failed',attempts=4,finished_at=now(),updated_at=now() WHERE tenant_id=$1::uuid AND id=$2::uuid",
        [tenantIds[0], result!.run_id],
      );
      const retryResponse = await request(port, tokens[0]!, `/auth/automation/runs/${result!.run_id}/retry`, {
        method: "POST", body: JSON.stringify({ dealerId: tenantIds[0] }),
      });
      assert.equal(retryResponse.status, 200, `${input.actionType} supports retry after a failed action`);
      assert.equal(((await retryResponse.json()) as { run: { status: string } }).run.status, "queued");
      const retryWorker = new AutomationEngineWorker(apiPool, 20); await retryWorker.start();
      try {
        for (let attempt = 0; attempt < 100; attempt++) {
          result = (await fixture.query<{ run_id: string; status: string; step_status: string | null; attempts: number; step_attempts: number }>(
            `SELECT r.id::text AS run_id,r.status,s.status AS step_status,r.attempts,s.attempts AS step_attempts
               FROM public.automation_runs r JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id
               LEFT JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id AND s.node_id=$3::uuid
              WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.id=$4::uuid`,
            [tenantIds[0], created.workflow.id, actionId, foreignEventId],
          )).rows[0];
          if ((result?.step_attempts ?? 0) >= 2) break;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      } finally { await retryWorker.stop(); }
      assert.equal(result?.step_status, "failed", `${input.actionType} keeps rejecting the foreign ${input.entityType} after retry`);
      assert.ok((result?.step_attempts ?? 0) >= 2, `${input.actionType} records the retried step`);
      await input.verifyUnchanged();
      const actionAudit = await fixture.query<{ total: number }>(
        "SELECT COUNT(*)::int AS total FROM public.admin_audit_events WHERE target_tenant_id=$1::uuid AND entity_id::text=$2::text AND action LIKE '%_by_automation'",
        [tenantIds[0], input.entityId],
      );
      assert.equal(actionAudit.rows[0]?.total, 0, `${input.actionType} must not audit changes to another dealer's entity, including after retry`);
    }
    const foreignContact = async () => fixture.query<{ display_name: string; tags: string[] }>(
      "SELECT display_name,tags FROM public.contacts WHERE tenant_id=$1::uuid AND id=$2::uuid", [tenantIds[1], foreignContactId],
    );
    await assertForeignEntityActionRejected({
      name: "Foreign contact tag guard", eventType: "contact.updated", entityType: "contact", entityId: foreignContactId,
      payload: { changedFields: ["displayName"] }, actionType: "contact.manage_tag", config: { action: "add", tag: "unauthorized" },
      verifyUnchanged: async () => assert.deepEqual((await foreignContact()).rows[0], { display_name: "CRM-05 foreign contact", tags: [] }),
    });
    await assertForeignEntityActionRejected({
      name: "Foreign contact field guard", eventType: "contact.updated", entityType: "contact", entityId: foreignContactId,
      payload: { changedFields: ["displayName"] }, actionType: "contact.update_field", config: { field: "displayName", value: "Changed by foreign dealer" },
      verifyUnchanged: async () => assert.deepEqual((await foreignContact()).rows[0], { display_name: "CRM-05 foreign contact", tags: [] }),
    });
    await assertForeignEntityActionRejected({
      name: "Foreign opportunity stage guard", eventType: "opportunity.stage_changed", entityType: "opportunity", entityId: foreignOpportunityId,
      payload: { previousStage: "new", stage: "working" }, actionType: "opportunity.update_stage", config: { stage: "won" },
      verifyUnchanged: async () => assert.equal((await fixture.query<{ stage: string }>("SELECT stage FROM public.opportunities WHERE tenant_id=$1::uuid AND id=$2::uuid", [tenantIds[1], foreignOpportunityId])).rows[0]?.stage, "new"),
    });
    await assertForeignEntityActionRejected({
      name: "Foreign opportunity assignment guard", eventType: "opportunity.assigned", entityType: "opportunity", entityId: foreignOpportunityId,
      payload: { previousAssigneeId: null, assigneeId: userIds[1] }, actionType: "opportunity.assign", config: { assignedUserId: userIds[0] },
      verifyUnchanged: async () => assert.equal((await fixture.query<{ assigned_user_id: string | null }>("SELECT assigned_user_id::text FROM public.opportunities WHERE tenant_id=$1::uuid AND id=$2::uuid", [tenantIds[1], foreignOpportunityId])).rows[0]?.assigned_user_id, null),
    });
    await assertForeignEntityActionRejected({
      name: "Foreign conversation assignment guard", eventType: "conversation.assigned", entityType: "conversation", entityId: foreignConversationId,
      payload: { contactId: foreignContactId, previousAssigneeId: null, assigneeId: null }, actionType: "conversation.assign", config: { assignedUserId: userIds[0] },
      verifyUnchanged: async () => assert.equal((await fixture.query<{ assigned_user_id: string | null }>("SELECT assigned_user_id::text FROM public.conversations WHERE tenant_id=$1::uuid AND id=$2::uuid", [tenantIds[1], foreignConversationId])).rows[0]?.assigned_user_id, null),
    });

    await assertForeignEntityActionRejected({
      name: "Foreign conversation read-state guard", eventType: "conversation.assigned", entityType: "conversation", entityId: foreignConversationId,
      payload: { contactId: foreignContactId, previousAssigneeId: null, assigneeId: null }, actionType: "conversation.update_read_status", config: { isRead: true },
      verifyUnchanged: async () => assert.equal((await fixture.query<{ is_read: boolean }>("SELECT read_at IS NOT NULL AS is_read FROM public.conversations WHERE tenant_id=$1::uuid AND id=$2::uuid", [tenantIds[1], foreignConversationId])).rows[0]?.is_read, false),
    });

    await fixture.query("CREATE SEQUENCE IF NOT EXISTS public.crm05f_retry_fault_seq");
    await fixture.query("GRANT USAGE, SELECT ON SEQUENCE public.crm05f_retry_fault_seq TO bdc");
    await fixture.query("CREATE OR REPLACE FUNCTION public.crm05f_retry_fault() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.id::text=TG_ARGV[0] AND current_setting('app.automation_origin',true)='system' AND nextval('public.crm05f_retry_fault_seq')=1 THEN RAISE EXCEPTION 'CRM-05-F transient test failure'; END IF; RETURN NEW; END $$");
    async function assertTransientActionRetry(input: {
      name: string; eventType: string; entityType: string; entityId: string; payload: Record<string, unknown>;
      actionType: string; config: Record<string, unknown>; table: "contacts" | "opportunities" | "conversations" | "appointments";
      auditAction: string; verifyBefore: () => Promise<void>; verifyAfter: () => Promise<void>;
    }): Promise<void> {
      const triggerId = randomUUID(); const actionId = randomUUID(); const endId = randomUUID(); const outboxId = randomUUID();
      const definition = { schemaVersion: 1, name: input.name, nodes: [
        { id: triggerId, type: "trigger.event", position: { x: 0, y: 0 }, config: { eventType: input.eventType } },
        { id: actionId, type: input.actionType, position: { x: 300, y: 0 }, config: input.config },
        { id: endId, type: "flow.end", position: { x: 600, y: 0 }, config: { outcome: "complete" } },
      ], edges: [
        { id: randomUUID(), source: triggerId, sourcePort: "next", target: actionId, targetPort: "in" },
        { id: randomUUID(), source: actionId, sourcePort: "next", target: endId, targetPort: "in" },
      ] };
      const save = await request(port, tokens[0]!, "/auth/automation/workflows/" + created.workflow.id + "/draft?dealerId=" + tenantIds[0], {
        method: "PUT", body: JSON.stringify({ dealerId: tenantIds[0], name: definition.name, definition, expectedRevision: workflowRevision }),
      });
      assert.equal(save.status, 200, "save transient retry workflow: " + input.name);
      workflowRevision += 1;
      const publish = await request(port, tokens[0]!, "/auth/automation/workflows/" + created.workflow.id + "/publish", {
        method: "POST", body: JSON.stringify({ dealerId: tenantIds[0], expectedRevision: workflowRevision }),
      });
      assert.equal(publish.status, 200, "publish transient retry workflow: " + input.name);
      const auditBefore = (await fixture.query<{ total: number }>(
        "SELECT COUNT(*)::int AS total FROM public.admin_audit_events WHERE target_tenant_id=$1::uuid AND entity_id::text=$2::text AND action=$3",
        [tenantIds[0], input.entityId, input.auditAction],
      )).rows[0]!.total;
      await fixture.query("BEGIN"); await fixture.query("SET LOCAL ROLE bdc"); await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantIds[0]]);
      await fixture.query(
        "INSERT INTO public.automation_event_outbox (id,tenant_id,event_type,origin,actor_type,actor_id,entity_type,entity_id,payload) VALUES ($1::uuid,$2::uuid,$3,'crm','user','crm05f-transient-retry',$4,$5::uuid,$6::jsonb)",
        [outboxId, tenantIds[0], input.eventType, input.entityType, input.entityId, JSON.stringify(input.payload)],
      );
      await fixture.query("COMMIT");
      await fixture.query("DROP TRIGGER IF EXISTS crm05f_retry_fault ON public." + input.table);
      await fixture.query("CREATE TRIGGER crm05f_retry_fault BEFORE UPDATE ON public." + input.table + " FOR EACH ROW EXECUTE FUNCTION public.crm05f_retry_fault('" + input.entityId + "')");
      await fixture.query("SELECT setval('public.crm05f_retry_fault_seq',1,false)");
      try {
        const faultWorker = new AutomationEngineWorker(apiPool, 20); await faultWorker.start();
        let run: { id: string; status: string; step_status: string | null; step_attempts: number } | undefined;
        try {
          for (let attempt = 0; attempt < 100; attempt++) {
            run = (await fixture.query<{ id: string; status: string; step_status: string | null; step_attempts: number }>(
              "SELECT r.id::text AS id,r.status,s.status AS step_status,s.attempts AS step_attempts FROM public.automation_runs r JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id LEFT JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id AND s.node_id=$3::uuid WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.id=$4::uuid",
              [tenantIds[0], created.workflow.id, actionId, outboxId],
            )).rows[0];
            if (run?.step_status === "failed") break;
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
        } finally { await faultWorker.stop(); }
        assert.equal(run?.step_status, "failed", input.actionType + " fails once on a transient database error");
        await input.verifyBefore();
        assert.equal((await fixture.query<{ total: number }>(
          "SELECT COUNT(*)::int AS total FROM public.admin_audit_events WHERE target_tenant_id=$1::uuid AND entity_id::text=$2::text AND action=$3",
          [tenantIds[0], input.entityId, input.auditAction],
        )).rows[0]?.total, auditBefore, input.actionType + " does not audit the rolled-back attempt");
        await fixture.query("UPDATE public.automation_runs SET status='failed',attempts=4,finished_at=now(),updated_at=now() WHERE tenant_id=$1::uuid AND id=$2::uuid", [tenantIds[0], run!.id]);
        const retryResponse = await request(port, tokens[0]!, "/auth/automation/runs/" + run!.id + "/retry", {
          method: "POST", body: JSON.stringify({ dealerId: tenantIds[0] }),
        });
        assert.equal(retryResponse.status, 200, input.actionType + " accepts retry after failure");
        const recoveryWorker = new AutomationEngineWorker(apiPool, 20); await recoveryWorker.start();
        try {
          for (let attempt = 0; attempt < 100; attempt++) {
            run = (await fixture.query<{ id: string; status: string; step_status: string | null; step_attempts: number }>(
              "SELECT r.id::text AS id,r.status,s.status AS step_status,s.attempts AS step_attempts FROM public.automation_runs r JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id LEFT JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id AND s.node_id=$3::uuid WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.id=$4::uuid",
              [tenantIds[0], created.workflow.id, actionId, outboxId],
            )).rows[0];
            if (run?.status === "succeeded" && (run.step_attempts ?? 0) >= 2) break;
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
        } finally { await recoveryWorker.stop(); }
        assert.equal(run?.status, "succeeded", input.actionType + " recovers on retry");
        assert.equal(run?.step_status, "succeeded");
        assert.ok((run?.step_attempts ?? 0) >= 2);
        await input.verifyAfter();
        assert.equal((await fixture.query<{ total: number }>(
          "SELECT COUNT(*)::int AS total FROM public.admin_audit_events WHERE target_tenant_id=$1::uuid AND entity_id::text=$2::text AND action=$3",
          [tenantIds[0], input.entityId, input.auditAction],
        )).rows[0]?.total, auditBefore + 1, input.actionType + " produces one audit after recovery");
      } finally {
        await fixture.query("DROP TRIGGER IF EXISTS crm05f_retry_fault ON public." + input.table);
      }
    }
    try {
      await assertTransientActionRetry({
        name: "Transient contact tag retry", eventType: "contact.updated", entityType: "contact", entityId: contactId,
        payload: { changedFields: ["displayName"] }, actionType: "contact.manage_tag", config: { action: "add", tag: "retry-transient" },
        table: "contacts", auditAction: "contact.tag_added_by_automation",
        verifyBefore: async () => assert.deepEqual((await fixture.query<{ tags: string[] }>("SELECT tags FROM public.contacts WHERE tenant_id=$1::uuid AND id=$2::uuid", [tenantIds[0], contactId])).rows[0]?.tags, []),
        verifyAfter: async () => assert.deepEqual((await fixture.query<{ tags: string[] }>("SELECT tags FROM public.contacts WHERE tenant_id=$1::uuid AND id=$2::uuid", [tenantIds[0], contactId])).rows[0]?.tags, ["retry-transient"]),
      });
      await assertTransientActionRetry({
        name: "Transient contact field retry", eventType: "contact.updated", entityType: "contact", entityId: contactId,
        payload: { changedFields: ["preferredLanguage"] }, actionType: "contact.update_field", config: { field: "displayName", value: "Recovered display name" },
        table: "contacts", auditAction: "contact.field_updated_by_automation",
        verifyBefore: async () => assert.equal((await fixture.query<{ display_name: string }>("SELECT display_name FROM public.contacts WHERE tenant_id=$1::uuid AND id=$2::uuid", [tenantIds[0], contactId])).rows[0]?.display_name, "CRM-05 tag test updated"),
        verifyAfter: async () => assert.equal((await fixture.query<{ display_name: string }>("SELECT display_name FROM public.contacts WHERE tenant_id=$1::uuid AND id=$2::uuid", [tenantIds[0], contactId])).rows[0]?.display_name, "Recovered display name"),
      });
      await assertTransientActionRetry({
        name: "Transient opportunity assignment retry", eventType: "opportunity.assigned", entityType: "opportunity", entityId: opportunityId,
        payload: { previousAssigneeId: null, assigneeId: userIds[0] }, actionType: "opportunity.assign", config: { assignedUserId: null },
        table: "opportunities", auditAction: "opportunity.assigned_by_automation",
        verifyBefore: async () => assert.equal((await fixture.query<{ assigned_user_id: string | null }>("SELECT assigned_user_id::text FROM public.opportunities WHERE tenant_id=$1::uuid AND id=$2::uuid", [tenantIds[0], opportunityId])).rows[0]?.assigned_user_id, userIds[0]),
        verifyAfter: async () => assert.equal((await fixture.query<{ assigned_user_id: string | null }>("SELECT assigned_user_id::text FROM public.opportunities WHERE tenant_id=$1::uuid AND id=$2::uuid", [tenantIds[0], opportunityId])).rows[0]?.assigned_user_id, null),
      });
      await assertTransientActionRetry({
        name: "Transient conversation assignment retry", eventType: "conversation.assigned", entityType: "conversation", entityId: conversationId,
        payload: { contactId, previousAssigneeId: null, assigneeId: userIds[0] }, actionType: "conversation.assign", config: { assignedUserId: null },
        table: "conversations", auditAction: "conversation.assigned_by_automation",
        verifyBefore: async () => assert.equal((await fixture.query<{ assigned_user_id: string | null }>("SELECT assigned_user_id::text FROM public.conversations WHERE tenant_id=$1::uuid AND id=$2::uuid", [tenantIds[0], conversationId])).rows[0]?.assigned_user_id, userIds[0]),
        verifyAfter: async () => assert.equal((await fixture.query<{ assigned_user_id: string | null }>("SELECT assigned_user_id::text FROM public.conversations WHERE tenant_id=$1::uuid AND id=$2::uuid", [tenantIds[0], conversationId])).rows[0]?.assigned_user_id, null),
      });
      await fixture.query("UPDATE public.conversations SET read_at=now() WHERE tenant_id=$1::uuid AND id=$2::uuid", [tenantIds[0], conversationId]);
      await assertTransientActionRetry({
        name: "Transient conversation read-state retry", eventType: "conversation.assigned", entityType: "conversation", entityId: conversationId,
        payload: { contactId, previousAssigneeId: null, assigneeId: userIds[0] }, actionType: "conversation.update_read_status", config: { isRead: false },
        table: "conversations", auditAction: "conversation.read_status_updated_by_automation",
        verifyBefore: async () => assert.equal((await fixture.query<{ is_read: boolean }>("SELECT read_at IS NOT NULL AS is_read FROM public.conversations WHERE tenant_id=$1::uuid AND id=$2::uuid", [tenantIds[0], conversationId])).rows[0]?.is_read, true),
        verifyAfter: async () => assert.equal((await fixture.query<{ is_read: boolean }>("SELECT read_at IS NOT NULL AS is_read FROM public.conversations WHERE tenant_id=$1::uuid AND id=$2::uuid", [tenantIds[0], conversationId])).rows[0]?.is_read, false),
      });
      await assertTransientActionRetry({
        name: "Transient appointment status retry", eventType: "appointment.status_changed", entityType: "appointment", entityId: appointmentId,
        payload: { previousStatus: "scheduled", status: "confirmed" }, actionType: "appointment.update_status", config: { status: "no_show" },
        table: "appointments", auditAction: "appointment.status_updated_by_automation",
        verifyBefore: async () => assert.equal((await fixture.query<{ status: string }>("SELECT status FROM public.appointments WHERE tenant_id=$1::uuid AND id=$2::uuid", [tenantIds[0], appointmentId])).rows[0]?.status, "confirmed"),
        verifyAfter: async () => assert.equal((await fixture.query<{ status: string }>("SELECT status FROM public.appointments WHERE tenant_id=$1::uuid AND id=$2::uuid", [tenantIds[0], appointmentId])).rows[0]?.status, "no_show"),
      });
    } finally {
      await fixture.query("DROP TRIGGER IF EXISTS crm05f_retry_fault ON public.contacts");
      await fixture.query("DROP TRIGGER IF EXISTS crm05f_retry_fault ON public.opportunities");
      await fixture.query("DROP TRIGGER IF EXISTS crm05f_retry_fault ON public.conversations");
      await fixture.query("DROP TRIGGER IF EXISTS crm05f_retry_fault ON public.appointments");
      await fixture.query("DROP FUNCTION IF EXISTS public.crm05f_retry_fault()");
      await fixture.query("DROP SEQUENCE IF EXISTS public.crm05f_retry_fault_seq");
    }
    const taskTriggerId = randomUUID(); const taskActionId = randomUUID(); const taskEndId = randomUUID(); const taskEventId = randomUUID();
    const taskDefinition = { schemaVersion: 1, name: "CRM-05-F crear tarea", nodes: [
      { id: taskTriggerId, type: "trigger.event", position: { x: 0, y: 0 }, config: { eventType: "contact.created" } },
      { id: taskActionId, type: "task.create", position: { x: 300, y: 0 }, config: { title: "Llamar para seguimiento", description: "Confirmar recepción", assignedUserId: userIds[0], dueInHours: 48 } },
      { id: taskEndId, type: "flow.end", position: { x: 600, y: 0 }, config: { outcome: "complete" } },
    ], edges: [
      { id: randomUUID(), source: taskTriggerId, sourcePort: "next", target: taskActionId, targetPort: "in" },
      { id: randomUUID(), source: taskActionId, sourcePort: "next", target: taskEndId, targetPort: "in" },
    ] };
    const saveTaskDraft = await request(port, tokens[0]!, "/auth/automation/workflows/" + created.workflow.id + "/draft?dealerId=" + tenantIds[0], {
      method: "PUT", body: JSON.stringify({ dealerId: tenantIds[0], name: taskDefinition.name, definition: taskDefinition, expectedRevision: workflowRevision }),
    });
    assert.equal(saveTaskDraft.status, 200, "task.create draft validates and saves"); workflowRevision += 1;
    const publishTask = await request(port, tokens[0]!, "/auth/automation/workflows/" + created.workflow.id + "/publish", {
      method: "POST", body: JSON.stringify({ dealerId: tenantIds[0], expectedRevision: workflowRevision }),
    });
    assert.equal(publishTask.status, 200, "task.create is a publishable CRM action");
    await fixture.query("BEGIN"); await fixture.query("SET LOCAL ROLE bdc"); await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantIds[0]]);
    await fixture.query(
      "INSERT INTO public.automation_event_outbox (id,tenant_id,event_type,origin,actor_type,actor_id,entity_type,entity_id,payload) VALUES ($1::uuid,$2::uuid,'contact.created','crm','user','crm05f-task-e2e','contact',$3::uuid,'{\"source\":\"manual\"}'::jsonb)",
      [taskEventId, tenantIds[0], contactId],
    );
    await fixture.query("COMMIT");
    const taskWorker = new AutomationEngineWorker(apiPool, 20); await taskWorker.start();
    let taskRun: { id: string; status: string; step_status: string | null; task_id: string | null } | undefined;
    try {
      for (let attempt = 0; attempt < 100; attempt++) {
        taskRun = (await fixture.query<{ id: string; status: string; step_status: string | null; task_id: string | null }>(
          "SELECT r.id::text AS id,r.status,s.status AS step_status,s.output_snapshot->>'taskId' AS task_id FROM public.automation_runs r JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id LEFT JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id AND s.node_id=$3::uuid WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.id=$4::uuid",
          [tenantIds[0], created.workflow.id, taskActionId, taskEventId],
        )).rows[0];
        if (taskRun?.status === "succeeded") break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    } finally { await taskWorker.stop(); }
    assert.equal(taskRun?.status, "succeeded", "task.create completes its automation run");
    assert.equal(taskRun?.step_status, "succeeded"); assert.ok(taskRun?.task_id);
    const taskRow = await fixture.query<{ tenant_id: string; contact_id: string; title: string; description: string; status: string; assigned_user_id: string; due_at: Date }>(
      "SELECT tenant_id::text,contact_id::text,title,description,status,assigned_user_id::text,due_at FROM public.crm_tasks WHERE tenant_id=$1::uuid AND id=$2::uuid",
      [tenantIds[0], taskRun!.task_id],
    );
    assert.deepEqual({ ...taskRow.rows[0], tenant_id: undefined, contact_id: undefined, assigned_user_id: undefined, due_at: undefined }, { title: "Llamar para seguimiento", description: "Confirmar recepción", status: "open", tenant_id: undefined, contact_id: undefined, assigned_user_id: undefined, due_at: undefined });
    assert.equal(taskRow.rows[0]?.tenant_id, tenantIds[0]); assert.equal(taskRow.rows[0]?.contact_id, contactId); assert.equal(taskRow.rows[0]?.assigned_user_id, userIds[0]);
    assert.ok(taskRow.rows[0]?.due_at && taskRow.rows[0].due_at.getTime() > Date.now() + 47 * 60 * 60 * 1000);
    const taskList = await request(port, tokens[0]!, "/auth/tasks?dealerId=" + tenantIds[0] + "&status=open"); assert.equal(taskList.status, 200);
    const listedTasks = await taskList.json() as { tasks: Array<{ id: string; title: string }> };
    assert.ok(listedTasks.tasks.some((item) => item.id === taskRun!.task_id && item.title === "Llamar para seguimiento"));
    const taskCompleted = await request(port, tokens[0]!, "/auth/tasks/" + taskRun!.task_id + "?dealerId=" + tenantIds[0], { method: "PATCH", body: JSON.stringify({ status: "completed" }) });
    assert.equal(taskCompleted.status, 200, "task status can be updated from the CRM");
    assert.equal(((await taskCompleted.json()) as { task: { status: string } }).task.status, "completed");
    const taskAudit = await fixture.query<{ total: number }>("SELECT COUNT(*)::int AS total FROM public.admin_audit_events WHERE target_tenant_id=$1::uuid AND entity_id::text=$2::text AND category='tasks'", [tenantIds[0], taskRun!.task_id]);
    assert.equal(taskAudit.rows[0]?.total, 2, "task creation and completion are audited");

    const notificationWorkflow = await request(port,tokens[0]!,"/auth/automation/workflows",{method:"POST",body:JSON.stringify({dealerId:tenantIds[0],name:"CRM-05-H internal notification"})});
    assert.equal(notificationWorkflow.status,201);
    const notificationWorkflowId=((await notificationWorkflow.json()) as {workflow:{id:string}}).workflow.id;
    const notificationTriggerId=randomUUID(); const notificationActionId=randomUUID(); const notificationEndId=randomUUID(); const notificationEventId=randomUUID();
    const notificationDefinition={schemaVersion:1,name:"CRM-05-H internal notification",nodes:[
      {id:notificationTriggerId,type:"trigger.event",position:{x:0,y:0},config:{eventType:"contact.created"}},
      {id:notificationActionId,type:"notification.create",position:{x:300,y:0},config:{recipientUserId:userIds[0],title:"Lead requiere seguimiento",body:"Revisa la consulta recién recibida."}},
      {id:notificationEndId,type:"flow.end",position:{x:600,y:0},config:{outcome:"complete"}},
    ],edges:[
      {id:randomUUID(),source:notificationTriggerId,sourcePort:"next",target:notificationActionId,targetPort:"in"},
      {id:randomUUID(),source:notificationActionId,sourcePort:"next",target:notificationEndId,targetPort:"in"},
    ]};
    const saveNotificationDraft=await request(port,tokens[0]!,"/auth/automation/workflows/"+notificationWorkflowId+"/draft?dealerId="+tenantIds[0],{method:"PUT",body:JSON.stringify({dealerId:tenantIds[0],name:notificationDefinition.name,definition:notificationDefinition,expectedRevision:1})});
    assert.equal(saveNotificationDraft.status,200,"notification.create draft validates and saves");
    const publishNotification=await request(port,tokens[0]!,"/auth/automation/workflows/"+notificationWorkflowId+"/publish",{method:"POST",body:JSON.stringify({dealerId:tenantIds[0],expectedRevision:2})});
    assert.equal(publishNotification.status,200,"notification.create is publishable");
    await fixture.query("BEGIN"); await fixture.query("SET LOCAL ROLE bdc"); await fixture.query("SELECT set_config('app.tenant_id',$1,true)",[tenantIds[0]]);
    await fixture.query("INSERT INTO public.automation_event_outbox (id,tenant_id,event_type,origin,actor_type,actor_id,entity_type,entity_id,payload) VALUES ($1::uuid,$2::uuid,'contact.created','crm','user','crm05h-notification-e2e','contact',$3::uuid,'{\"source\":\"manual\"}'::jsonb)",[notificationEventId,tenantIds[0],contactId]);
    await fixture.query("COMMIT");
    const notificationWorker=new AutomationEngineWorker(apiPool,20); await notificationWorker.start();
    let notificationRun:{id:string;status:string;step_status:string|null;notification_id:string|null}|undefined;
    try {
      for(let attempt=0;attempt<100;attempt++) {
        notificationRun=(await fixture.query<{id:string;status:string;step_status:string|null;notification_id:string|null}>(
          "SELECT r.id::text AS id,r.status,s.status AS step_status,s.output_snapshot->>'notificationId' AS notification_id FROM public.automation_runs r JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id LEFT JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id AND s.node_id=$3::uuid WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.id=$4::uuid",
          [tenantIds[0],notificationWorkflowId,notificationActionId,notificationEventId],
        )).rows[0];
        if(notificationRun?.status==="succeeded") break;
        await new Promise((resolve)=>setTimeout(resolve,20));
      }
    } finally { await notificationWorker.stop(); }
    assert.equal(notificationRun?.status,"succeeded"); assert.equal(notificationRun?.step_status,"succeeded"); assert.ok(notificationRun?.notification_id);
    const notificationRow=await fixture.query<{tenant_id:string;recipient_user_id:string;title:string;body:string;reference:string}>(
      "SELECT tenant_id::text,recipient_user_id::text,title,body,automation_reference_id AS reference FROM public.crm_notifications WHERE tenant_id=$1::uuid AND id=$2::uuid",
      [tenantIds[0],notificationRun!.notification_id],
    );
    assert.deepEqual(notificationRow.rows[0],{tenant_id:tenantIds[0],recipient_user_id:userIds[0],title:"Lead requiere seguimiento",body:"Revisa la consulta recién recibida.",reference:"automation:"+notificationRun!.id+":"+notificationActionId});
    const notificationList=await request(port,tokens[0]!,"/auth/notifications"); assert.equal(notificationList.status,200);
    const listedNotifications=await notificationList.json() as {notifications:Array<{id:string;dealerId:string;title:string;readAt:string|null}>};
    assert.ok(listedNotifications.notifications.some((item)=>item.id===notificationRun!.notification_id&&item.dealerId===tenantIds[0]&&item.title==="Lead requiere seguimiento"&&!item.readAt));
    const foreignNotificationList=await request(port,tokens[1]!,"/auth/notifications"); assert.equal(foreignNotificationList.status,200);
    assert.deepEqual((await foreignNotificationList.json() as {notifications:Array<{id:string}>}).notifications,[]);
    const markNotificationRead=await request(port,tokens[0]!,"/auth/notifications/"+notificationRun!.notification_id+"/read?dealerId="+tenantIds[0],{method:"PATCH"}); assert.equal(markNotificationRead.status,200);
    assert.ok(((await markNotificationRead.json()) as {notification:{readAt:string|null}}).notification.readAt);
    const crossDealerNotificationRead=await request(port,tokens[1]!,"/auth/notifications/"+notificationRun!.notification_id+"/read?dealerId="+tenantIds[0],{method:"PATCH"}); assert.equal(crossDealerNotificationRead.status,403);
    const sandboxContactId=randomUUID(); const sandboxConversationId=randomUUID();
    const sandboxWorkflow=await request(port,tokens[0]!,"/auth/automation/workflows",{method:"POST",body:JSON.stringify({dealerId:tenantIds[0],name:"CRM-05-H sandbox message"})}); assert.equal(sandboxWorkflow.status,201);
    const sandboxWorkflowId=((await sandboxWorkflow.json()) as {workflow:{id:string}}).workflow.id;
    const sandboxTriggerId=randomUUID(); const sandboxActionId=randomUUID(); const sandboxEndId=randomUUID(); let sandboxEventId=""; const sandboxMessageId=randomUUID();
    const sandboxDefinition={schemaVersion:1,name:"CRM-05-H sandbox message",nodes:[
      {id:sandboxTriggerId,type:"trigger.event",position:{x:0,y:0},config:{eventType:"message.received"}},
      {id:sandboxActionId,type:"message.send",position:{x:300,y:0},config:{body:"Gracias por escribirnos. (simulación local)"}},
      {id:sandboxEndId,type:"flow.end",position:{x:600,y:0},config:{outcome:"complete"}},
    ],edges:[
      {id:randomUUID(),source:sandboxTriggerId,sourcePort:"next",target:sandboxActionId,targetPort:"in"},
      {id:randomUUID(),source:sandboxActionId,sourcePort:"next",target:sandboxEndId,targetPort:"in"},
    ]};
    const saveSandbox=await request(port,tokens[0]!,"/auth/automation/workflows/"+sandboxWorkflowId+"/draft?dealerId="+tenantIds[0],{method:"PUT",body:JSON.stringify({dealerId:tenantIds[0],name:sandboxDefinition.name,definition:sandboxDefinition,expectedRevision:1})}); assert.equal(saveSandbox.status,200,"message.send validates only on inbound-message trigger");
    const publishSandbox=await request(port,tokens[0]!,"/auth/automation/workflows/"+sandboxWorkflowId+"/publish",{method:"POST",body:JSON.stringify({dealerId:tenantIds[0],expectedRevision:2})}); assert.equal(publishSandbox.status,200,"sandbox message action is publishable");
    await fixture.query("BEGIN"); await fixture.query("SET LOCAL ROLE bdc"); await fixture.query("SELECT set_config('app.tenant_id',$1,true)",[tenantIds[0]]);
    await fixture.query("INSERT INTO public.contacts (id,tenant_id,provider_contact_id,display_name,preferred_language,consent_state) VALUES ($1::uuid,$2::uuid,$3,$4,'es','granted')",[sandboxContactId,tenantIds[0],`crm05h:${sandboxContactId}`,"CRM05H Sandbox Contact"]);
    await fixture.query("INSERT INTO public.conversations (id,tenant_id,contact_id,provider_conversation_id,channel,state) VALUES ($1::uuid,$2::uuid,$3::uuid,$4,'messenger','open')",[sandboxConversationId,tenantIds[0],sandboxContactId,`crm05h:${sandboxConversationId}`]);
    await fixture.query("INSERT INTO public.messages (id,tenant_id,conversation_id,direction,sender_type,content) VALUES ($1::uuid,$2::uuid,$3::uuid,'inbound','client','Quiero conocer más')",[sandboxMessageId,tenantIds[0],sandboxConversationId]);
    sandboxEventId=(await fixture.query<{id:string}>("SELECT id::text AS id FROM public.automation_event_outbox WHERE tenant_id=$1::uuid AND entity_id=$2::uuid AND event_type='message.received' ORDER BY created_at,id LIMIT 1",[tenantIds[0],sandboxMessageId])).rows[0]?.id??"";
    assert.ok(sandboxEventId,"the inbound message trigger created a durable event");
    await fixture.query("COMMIT");
    let sandboxRun:{id:string;status:string;step_status:string|null;delivery_id:string|null;step_output:unknown;last_error:string|null}|undefined;
    const readSandboxRun=async()=> (await fixture.query<{id:string;status:string;step_status:string|null;delivery_id:string|null;step_output:unknown;last_error:string|null}>(
      "SELECT r.id::text AS id,r.status,r.last_error,s.status AS step_status,s.output_snapshot->>'deliveryId' AS delivery_id,s.output_snapshot AS step_output FROM public.automation_runs r JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id LEFT JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id AND s.node_id=$3::uuid WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.id=$4::uuid",
      [tenantIds[0],sandboxWorkflowId,sandboxActionId,sandboxEventId])).rows[0];
    const disabledSandboxWorker=new AutomationEngineWorker(apiPool,20); await disabledSandboxWorker.start();
    try { for(let attempt=0;attempt<100;attempt++) { sandboxRun=await readSandboxRun(); if(sandboxRun?.status==="queued"&&sandboxRun.step_status==="failed") break; await new Promise((resolve)=>setTimeout(resolve,20)); } } finally { await disabledSandboxWorker.stop(); }
    assert.equal(sandboxRun?.status,"queued"); assert.equal(sandboxRun?.step_status,"failed"); assert.match(sandboxRun?.last_error??"",/sandbox.*deshabilitado/i,"failed sandbox attempts are visible and queued for retry");
    await fixture.query("BEGIN"); await fixture.query("SET LOCAL ROLE bdc"); await fixture.query("SELECT set_config('app.tenant_id',$1,true)",[tenantIds[0]]); await fixture.query("UPDATE public.automation_runs SET available_at=now() WHERE tenant_id=$1::uuid AND id=$2::uuid",[tenantIds[0],sandboxRun!.id]); await fixture.query("COMMIT");
    const sandboxWorker=new AutomationEngineWorker(apiPool,20,undefined,true); await sandboxWorker.start();
    try { for(let attempt=0;attempt<150;attempt++) { sandboxRun=await readSandboxRun(); if(sandboxRun?.status==="succeeded") break; await new Promise((resolve)=>setTimeout(resolve,20)); } } finally { await sandboxWorker.stop(); }
    assert.equal(sandboxRun?.status,"succeeded"); assert.equal(sandboxRun?.step_status,"succeeded"); assert.ok(sandboxRun?.delivery_id,JSON.stringify(sandboxRun));
    assert.deepEqual(sandboxRun?.step_output,{status:"simulated",sandbox:true,deliveryId:sandboxRun!.delivery_id,channel:"messenger",created:true});
    const sandboxRows=await fixture.query<{count:number;tenant_id:string;body:string}>("SELECT COUNT(*)::int AS count,MIN(tenant_id::text) AS tenant_id,MIN(body) AS body FROM public.automation_sandbox_deliveries WHERE tenant_id=$1::uuid AND reference_key=$2",[tenantIds[0],"automation:"+sandboxRun!.id+":"+sandboxActionId]);
    assert.deepEqual(sandboxRows.rows[0],{count:1,tenant_id:tenantIds[0],body:"Gracias por escribirnos. (simulación local)"},"sandbox delivery is persisted once under the run/dealer idempotency key");
    const blockedCases=[
      {name:"consent",content:"Hola",consent:"unknown",ageHours:0,reply:false,reason:"consent_not_granted"},
      {name:"optout",content:"STOP",consent:"granted",ageHours:0,reply:false,reason:"opt_out"},
      {name:"window",content:"Hola",consent:"granted",ageHours:25,reply:false,reason:"messaging_window_expired"},
      {name:"reply",content:"Hola",consent:"granted",ageHours:0,reply:true,reason:"client_replied_after_trigger"},
    ] as const;
    const blockedEvents:Array<{name:string;eventId:string;contactId:string;reason:string}> = [];
    await fixture.query("BEGIN"); await fixture.query("SET LOCAL ROLE bdc"); await fixture.query("SELECT set_config('app.tenant_id',$1,true)",[tenantIds[0]]);
    for(const scenario of blockedCases) {
      const blockedContactId=randomUUID(); const blockedConversationId=randomUUID(); const triggeringMessageId=randomUUID();
      await fixture.query("INSERT INTO public.contacts (id,tenant_id,provider_contact_id,display_name,preferred_language,consent_state) VALUES ($1::uuid,$2::uuid,$3,$4,'es',$5)",[blockedContactId,tenantIds[0],`crm05h:${blockedContactId}`,`CRM05H ${scenario.name}`,scenario.consent]);
      await fixture.query("INSERT INTO public.conversations (id,tenant_id,contact_id,provider_conversation_id,channel,state) VALUES ($1::uuid,$2::uuid,$3::uuid,$4,'messenger','open')",[blockedConversationId,tenantIds[0],blockedContactId,`crm05h:${blockedConversationId}`]);
      await fixture.query("INSERT INTO public.messages (id,tenant_id,conversation_id,direction,sender_type,content,created_at) VALUES ($1::uuid,$2::uuid,$3::uuid,'inbound','client',$4,now()-($5::integer*interval '1 hour'))",[triggeringMessageId,tenantIds[0],blockedConversationId,scenario.content,scenario.ageHours]);
      if(scenario.reply) await fixture.query("INSERT INTO public.messages (tenant_id,conversation_id,direction,sender_type,content) VALUES ($1::uuid,$2::uuid,'inbound','client','Otra pregunta')",[tenantIds[0],blockedConversationId]);
      const sourceEvent=(await fixture.query<{id:string}>("SELECT id::text AS id FROM public.automation_event_outbox WHERE tenant_id=$1::uuid AND entity_id=$2::uuid AND event_type='message.received' ORDER BY created_at,id LIMIT 1",[tenantIds[0],triggeringMessageId])).rows[0];
      assert.ok(sourceEvent,`trigger event created for ${scenario.name}`); blockedEvents.push({name:scenario.name,eventId:sourceEvent.id,contactId:blockedContactId,reason:scenario.reason});
    }
    await fixture.query("COMMIT");
    const blockedWorker=new AutomationEngineWorker(apiPool,20,undefined,true); await blockedWorker.start();
    try { for(let attempt=0;attempt<250;attempt++) { const results=await fixture.query<{event_id:string;status:string}>("SELECT e.id::text AS event_id,r.status FROM public.automation_runs r JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.id=ANY($3::uuid[])",[tenantIds[0],sandboxWorkflowId,blockedEvents.map((item)=>item.eventId)]); if(results.rows.length===blockedEvents.length&&results.rows.every((row)=>row.status==="succeeded")) break; await new Promise((resolve)=>setTimeout(resolve,20)); } } finally { await blockedWorker.stop(); }
    for(const blocked of blockedEvents) {
      const blockedRun=await fixture.query<{status:string;output:Record<string,unknown>}>("SELECT r.status,s.output_snapshot AS output FROM public.automation_runs r JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id AND s.node_id=$4::uuid WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND r.event_id=$3::uuid",[tenantIds[0],sandboxWorkflowId,blocked.eventId,sandboxActionId]);
      assert.equal(blockedRun.rows[0]?.status,"succeeded",`${blocked.name} policy block completes without sending`); assert.equal(blockedRun.rows[0]?.output?.reason,blocked.reason,`${blocked.name} policy is observable in run history`);
      if(blocked.name==="optout") assert.equal((await fixture.query<{consent_state:string}>("SELECT consent_state FROM public.contacts WHERE tenant_id=$1::uuid AND id=$2::uuid",[tenantIds[0],blocked.contactId])).rows[0]?.consent_state,"denied","STOP permanently updates the contact consent state");
    }
    const contextWorkflow = await request(port, tokens[0]!, "/auth/automation/workflows", { method: "POST", body: JSON.stringify({ dealerId: tenantIds[0], name: "CRM-05-G message context" }) });
    assert.equal(contextWorkflow.status, 201);
    const contextWorkflowId = ((await contextWorkflow.json()) as { workflow: { id: string } }).workflow.id;
    const contextTriggerId = randomUUID(); const contextNodeId = randomUUID(); const contextTrueEndId = randomUUID(); const contextFalseEndId = randomUUID(); const contextEventId = randomUUID(); const contextMessage = "Synthetic context phrase CRM05G-private";
    const contextDefinition = { schemaVersion: 1, name: "CRM-05-G message context", nodes: [
      { id: contextTriggerId, type: "trigger.event", position: { x: 0, y: 0 }, config: { eventType: "message.received" } },
      { id: contextNodeId, type: "conversation.evaluate_messages", position: { x: 300, y: 0 }, config: { source: "recent", operator: "contains", text: "CRM05G-private", maxMessages: 8 } },
      { id: contextTrueEndId, type: "flow.end", position: { x: 600, y: 0 }, config: { outcome: "complete" } },
      { id: contextFalseEndId, type: "flow.end", position: { x: 600, y: 180 }, config: { outcome: "stop" } },
    ], edges: [
      { id: randomUUID(), source: contextTriggerId, sourcePort: "next", target: contextNodeId, targetPort: "in" },
      { id: randomUUID(), source: contextNodeId, sourcePort: "true", target: contextTrueEndId, targetPort: "in" },
      { id: randomUUID(), source: contextNodeId, sourcePort: "false", target: contextFalseEndId, targetPort: "in" },
    ] };
    const saveContext = await request(port, tokens[0]!, `/auth/automation/workflows/${contextWorkflowId}/draft?dealerId=${tenantIds[0]}`, { method: "PUT", body: JSON.stringify({ dealerId: tenantIds[0], name: contextDefinition.name, definition: contextDefinition, expectedRevision: 1 }) });
    assert.equal(saveContext.status, 200, "bounded message context draft validates");
    const publishContext = await request(port, tokens[0]!, `/auth/automation/workflows/${contextWorkflowId}/publish`, { method: "POST", body: JSON.stringify({ dealerId: tenantIds[0], expectedRevision: 2 }) });
    assert.equal(publishContext.status, 200, "message-context workflows are publishable");
    await fixture.query("BEGIN"); await fixture.query("SET LOCAL ROLE bdc"); await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantIds[0]]);
    await fixture.query("INSERT INTO public.messages (tenant_id,conversation_id,direction,sender_type,content) VALUES ($1::uuid,$2::uuid,'inbound','client',$3)", [tenantIds[0], conversationId, contextMessage]);
    await fixture.query(
      `INSERT INTO public.automation_event_outbox (id,tenant_id,event_type,origin,actor_type,actor_id,entity_type,entity_id,payload)
       VALUES ($1::uuid,$2::uuid,'message.received','system','contact','crm05g-e2e','message',$3::uuid,$4::jsonb)`,
      [contextEventId, tenantIds[0], randomUUID(), JSON.stringify({ conversationId, contactId, channel: "messenger", senderType: "client" })],
    );
    await fixture.query("COMMIT");
    const contextWorker = new AutomationEngineWorker(apiPool, 20); await contextWorker.start();
    let contextRun: { status: string; step_status: string | null; input_snapshot: unknown; output_snapshot: unknown } | undefined;
    try {
      for (let attempt = 0; attempt < 100; attempt++) {
        contextRun = (await fixture.query<{ status: string; step_status: string | null; input_snapshot: unknown; output_snapshot: unknown }>(
          `SELECT r.status,s.status AS step_status,s.input_snapshot,s.output_snapshot FROM public.automation_runs r
             JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id
             LEFT JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id AND s.node_id=$3::uuid
            WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.id=$4::uuid`,
          [tenantIds[0], contextWorkflowId, contextNodeId, contextEventId],
        )).rows[0];
        if (contextRun?.status === "succeeded") break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    } finally { await contextWorker.stop(); }
    assert.equal(contextRun?.status, "succeeded", "message context evaluation completes");
    assert.equal(contextRun?.step_status, "succeeded");
    assert.equal(JSON.stringify(contextRun?.output_snapshot).includes(contextMessage), false, "message text never enters the persisted run output");
    assert.equal(JSON.stringify(contextRun?.input_snapshot).includes(contextMessage), false, "message text never enters the persisted step input");
    assert.deepEqual(contextRun?.output_snapshot, { matched: true, inspectedCount: 1, matchingCount: 1, selectedPort: "true" });

    const classificationWorkflow = await request(port, tokens[0]!, "/auth/automation/workflows", { method: "POST", body: JSON.stringify({ dealerId: tenantIds[0], name: "CRM-05-G AI classification" }) });
    assert.equal(classificationWorkflow.status, 201);
    const classificationWorkflowId = ((await classificationWorkflow.json()) as { workflow: { id: string } }).workflow.id;
    const classificationTriggerId = randomUUID(); const classificationNodeId = randomUUID(); const classificationTrueEndId = randomUUID(); const classificationFalseEndId = randomUUID();
    const classificationDefinition = { schemaVersion: 1, name: "CRM-05-G AI classification", nodes: [
      { id: classificationTriggerId, type: "trigger.event", position: { x: 0, y: 0 }, config: { eventType: "message.received" } },
      { id: classificationNodeId, type: "conversation.classify_intent", position: { x: 300, y: 0 }, config: { question: "¿El cliente pregunta por financiación?", maxMessages: 3 } },
      { id: classificationTrueEndId, type: "flow.end", position: { x: 600, y: 0 }, config: { outcome: "complete" } },
      { id: classificationFalseEndId, type: "flow.end", position: { x: 600, y: 180 }, config: { outcome: "stop" } },
    ], edges: [
      { id: randomUUID(), source: classificationTriggerId, sourcePort: "next", target: classificationNodeId, targetPort: "in" },
      { id: randomUUID(), source: classificationNodeId, sourcePort: "true", target: classificationTrueEndId, targetPort: "in" },
      { id: randomUUID(), source: classificationNodeId, sourcePort: "false", target: classificationFalseEndId, targetPort: "in" },
    ] };
    const saveClassification = await request(port, tokens[0]!, `/auth/automation/workflows/${classificationWorkflowId}/draft?dealerId=${tenantIds[0]}`, { method: "PUT", body: JSON.stringify({ dealerId: tenantIds[0], name: classificationDefinition.name, definition: classificationDefinition, expectedRevision: 1 }) });
    assert.equal(saveClassification.status, 200, "bounded classification draft validates");
    const disabledApp = express(); disabledApp.use(express.json()); disabledApp.use("/auth", createIdentityRouter(apiPool, { production: false }));
    const disabledServer = disabledApp.listen(0, "127.0.0.1"); await once(disabledServer, "listening"); const disabledAddress = disabledServer.address(); assert.ok(disabledAddress && typeof disabledAddress !== "string");
    try {
      const blockedPublish = await request(disabledAddress.port, tokens[0]!, `/auth/automation/workflows/${classificationWorkflowId}/publish`, { method: "POST", body: JSON.stringify({ dealerId: tenantIds[0], expectedRevision: 2 }) });
      assert.equal(blockedPublish.status, 400, "classification cannot be published when the local feature flag is disabled");
      assert.match(((await blockedPublish.json()) as { error: string }).error, /no está habilitada/);
    } finally { await new Promise<void>((resolve, reject) => disabledServer.close((error) => error ? reject(error) : resolve())); }
    const publishClassification = await request(port, tokens[0]!, `/auth/automation/workflows/${classificationWorkflowId}/publish`, { method: "POST", body: JSON.stringify({ dealerId: tenantIds[0], expectedRevision: 2 }) });
    assert.equal(publishClassification.status, 200, "classification workflows publish only when local AI is enabled");
    const classificationConversationId = randomUUID(); const classificationEventId = randomUUID(); const syntheticIntentText = "Estoy buscando financiar un auto y quiero conocer opciones.";
    await fixture.query("BEGIN"); await fixture.query("SET LOCAL ROLE bdc"); await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantIds[0]]);
    await fixture.query("INSERT INTO public.conversations (id,tenant_id,contact_id,provider_conversation_id,channel,state) VALUES ($1::uuid,$2::uuid,$3::uuid,$4,'messenger','open')", [classificationConversationId, tenantIds[0], contactId, `crm05g-ai:${randomUUID()}`]);
    for (let index = 0; index < 7; index++) await fixture.query(
      `INSERT INTO public.messages (tenant_id,conversation_id,direction,sender_type,content,created_at) VALUES ($1::uuid,$2::uuid,'inbound','client',$3,now()+($4::integer * interval '1 second'))`,
      [tenantIds[0], classificationConversationId, index === 6 ? syntheticIntentText : `Synthetic intent context ${index}`, index],
    );
    await fixture.query(`INSERT INTO public.automation_event_outbox (id,tenant_id,event_type,origin,actor_type,actor_id,entity_type,entity_id,payload) VALUES ($1::uuid,$2::uuid,'message.received','system','contact','crm05g-classify','message',$3::uuid,$4::jsonb)`, [classificationEventId, tenantIds[0], randomUUID(), JSON.stringify({ conversationId: classificationConversationId, contactId, channel: "messenger", senderType: "client" })]);
    await fixture.query("COMMIT");
    let classifierInput: { question: string; messages: Array<{ direction: string; content: string }> } | undefined;
    const classificationWorker = new AutomationEngineWorker(apiPool, 20, async (input) => {
      classifierInput = input;
      return { matched: input.messages.some((message) => message.content.includes("financiar")), confidence: 0.94 };
    });
    let classifiedRun: { status: string; step_status: string | null; input_snapshot: unknown; output_snapshot: unknown } | undefined;
    try {
      await classificationWorker.start();
      for (let attempt = 0; attempt < 150; attempt++) {
        classifiedRun = (await fixture.query<{ status: string; step_status: string | null; input_snapshot: unknown; output_snapshot: unknown }>(
          `SELECT r.status,s.status AS step_status,s.input_snapshot,s.output_snapshot FROM public.automation_runs r
             JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id
             LEFT JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id AND s.node_id=$3::uuid
            WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.id=$4::uuid`,
          [tenantIds[0], classificationWorkflowId, classificationNodeId, classificationEventId],
        )).rows[0];
        if (classifiedRun?.status === "succeeded") break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    } finally { await classificationWorker.stop(); }
    assert.equal(classifiedRun?.status, "succeeded", "intent classification reaches its true route");
    assert.equal(classifiedRun?.step_status, "succeeded");
    assert.equal(classifierInput?.question, "¿El cliente pregunta por financiación?");
    assert.equal(classifierInput?.messages.length, 3, "only the configured latest messages leave the database");
    assert.equal(classifierInput?.messages.at(-1)?.content, syntheticIntentText);
    assert.equal(JSON.stringify(classifiedRun?.input_snapshot).includes(syntheticIntentText), false, "classification step input never stores customer message content");
    assert.equal(JSON.stringify(classifiedRun?.output_snapshot).includes(syntheticIntentText), false, "classification output never stores customer message content");
    assert.deepEqual(classifiedRun?.output_snapshot, { matched: true, confidence: 0.94, selectedPort: "true", inspectedCount: 3 });

    const boundaryConversationId = randomUUID(); const boundaryEventId = randomUUID();
    await fixture.query("BEGIN"); await fixture.query("SET LOCAL ROLE bdc"); await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantIds[0]]);
    await fixture.query("INSERT INTO public.conversations (id,tenant_id,contact_id,provider_conversation_id,channel,state) VALUES ($1::uuid,$2::uuid,$3::uuid,$4,'messenger','open')", [boundaryConversationId, tenantIds[0], contactId, `crm05g-boundary:${randomUUID()}`]);
    for (let index = 0; index < 9; index++) {
      await fixture.query(
        `INSERT INTO public.messages (tenant_id,conversation_id,direction,sender_type,content,created_at)
         VALUES ($1::uuid,$2::uuid,'inbound','client',$3,now()+($4::integer * interval '1 second'))`,
        [tenantIds[0], boundaryConversationId, index === 0 ? "CRM05G-private-oldest" : `newer context message ${index}`, index],
      );
    }
    await fixture.query(
      `INSERT INTO public.automation_event_outbox (id,tenant_id,event_type,origin,actor_type,actor_id,entity_type,entity_id,payload)
       VALUES ($1::uuid,$2::uuid,'message.received','system','contact','crm05g-boundary','message',$3::uuid,$4::jsonb)`,
      [boundaryEventId, tenantIds[0], randomUUID(), JSON.stringify({ conversationId: boundaryConversationId, contactId, channel: "messenger", senderType: "client" })],
    );
    await fixture.query("COMMIT");
    const boundaryWorker = new AutomationEngineWorker(apiPool, 20); await boundaryWorker.start();
    let boundaryRun: { status: string; step_status: string | null; output_snapshot: unknown } | undefined;
    try {
      for (let attempt = 0; attempt < 100; attempt++) {
        boundaryRun = (await fixture.query<{ status: string; step_status: string | null; output_snapshot: unknown }>(
          `SELECT r.status,s.status AS step_status,s.output_snapshot FROM public.automation_runs r
             JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id
             LEFT JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id AND s.node_id=$3::uuid
            WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.id=$4::uuid`,
          [tenantIds[0], contextWorkflowId, contextNodeId, boundaryEventId],
        )).rows[0];
        if (boundaryRun?.status === "succeeded") break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    } finally { await boundaryWorker.stop(); }
    assert.deepEqual(boundaryRun, { status: "succeeded", step_status: "succeeded", output_snapshot: { matched: false, inspectedCount: 8, matchingCount: 0, selectedPort: "false" } }, "the bounded recent search excludes the ninth oldest message and selects false");

    const crm05gForeignContactId = randomUUID(); const crm05gForeignConversationId = randomUUID(); const foreignEventId = randomUUID(); const foreignMessage = "CRM05G cross dealer private content";
    await fixture.query("BEGIN"); await fixture.query("SET LOCAL ROLE bdc"); await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantIds[1]]);
    await fixture.query("INSERT INTO public.contacts (id,tenant_id,provider_contact_id,display_name) VALUES ($1::uuid,$2::uuid,$3,'CRM-05-G foreign synthetic')", [crm05gForeignContactId, tenantIds[1], `crm05g:${randomUUID()}`]);
    await fixture.query("INSERT INTO public.conversations (id,tenant_id,contact_id,provider_conversation_id,channel,state) VALUES ($1::uuid,$2::uuid,$3::uuid,$4,'messenger','open')", [crm05gForeignConversationId, tenantIds[1], crm05gForeignContactId, `crm05g-foreign:${randomUUID()}`]);
    await fixture.query("INSERT INTO public.messages (tenant_id,conversation_id,direction,sender_type,content) VALUES ($1::uuid,$2::uuid,'inbound','client',$3)", [tenantIds[1], crm05gForeignConversationId, foreignMessage]);
    await fixture.query("COMMIT");
    await fixture.query("BEGIN"); await fixture.query("SET LOCAL ROLE bdc"); await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantIds[0]]);
    await fixture.query(
      `INSERT INTO public.automation_event_outbox (id,tenant_id,event_type,origin,actor_type,actor_id,entity_type,entity_id,payload)
       VALUES ($1::uuid,$2::uuid,'message.received','system','contact','crm05g-cross-tenant','message',$3::uuid,$4::jsonb)`,
      [foreignEventId, tenantIds[0], randomUUID(), JSON.stringify({ conversationId: crm05gForeignConversationId, contactId, channel: "messenger", senderType: "client" })],
    );
    await fixture.query("COMMIT");
    let foreignIntentModelCalls = 0;
    const crossTenantWorker = new AutomationEngineWorker(apiPool, 20, async () => { foreignIntentModelCalls++; return { matched: false, confidence: 0.1 }; }); await crossTenantWorker.start();
    let crossTenantRun: { status: string; last_error: string | null; output_snapshot: unknown } | undefined;
    try {
      for (let attempt = 0; attempt < 150; attempt++) {
        crossTenantRun = (await fixture.query<{ status: string; last_error: string | null; output_snapshot: unknown }>(
          `SELECT r.status,r.last_error,s.output_snapshot FROM public.automation_runs r
             JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id
             LEFT JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id AND s.node_id=$3::uuid
            WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.id=$4::uuid`,
          [tenantIds[0], contextWorkflowId, contextNodeId, foreignEventId],
        )).rows[0];
        if (crossTenantRun?.last_error) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    } finally { await crossTenantWorker.stop(); }
    assert.match(crossTenantRun?.last_error ?? "", /No encontramos la conversación dentro del dealer/);
    assert.equal(JSON.stringify(crossTenantRun).includes(foreignMessage), false, "cross-tenant content is neither read into outputs nor logged");
    assert.equal(crossTenantRun?.output_snapshot, null);
    let foreignClassificationRun: { status: string; last_error: string | null; output_snapshot: unknown } | undefined;
    for (let attempt = 0; attempt < 150; attempt++) {
      foreignClassificationRun = (await fixture.query<{ status: string; last_error: string | null; output_snapshot: unknown }>(
        `SELECT r.status,r.last_error,s.output_snapshot FROM public.automation_runs r
           JOIN public.automation_event_outbox e ON e.tenant_id=r.tenant_id AND e.id=r.event_id
           LEFT JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id AND s.node_id=$3::uuid
          WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND e.id=$4::uuid`,
        [tenantIds[0], classificationWorkflowId, classificationNodeId, foreignEventId],
      )).rows[0];
      if (foreignClassificationRun?.last_error) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.match(foreignClassificationRun?.last_error ?? "", /No encontramos la conversación dentro del dealer/);
    assert.equal(foreignIntentModelCalls, 0, "cross-dealer conversation data is rejected before any model call");
    assert.equal(JSON.stringify(foreignClassificationRun).includes(foreignMessage), false, "cross-dealer message text never enters classifier logs");
    assert.equal(foreignClassificationRun?.output_snapshot, null);

    const controlTriggerId = randomUUID(); const controlEndId = randomUUID(); const eventId = randomUUID(); const runId = randomUUID();
    const snapshot = { schemaVersion: 1, name: "Run controls E2E", nodes: [
      { id: controlTriggerId, type: "trigger.event", position: { x: 0, y: 0 }, config: { eventType: "message.received" } },
      { id: controlEndId, type: "flow.end", position: { x: 300, y: 0 }, config: { outcome: "complete" } },
    ], edges: [{ id: randomUUID(), source: controlTriggerId, sourcePort: "next", target: controlEndId, targetPort: "in" }] };
    await fixture.query("BEGIN"); await fixture.query("SET LOCAL ROLE bdc"); await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantIds[0]]);
    await fixture.query(
      `INSERT INTO public.automation_event_outbox (id,tenant_id,event_type,origin,actor_type,entity_type,entity_id,payload)
       VALUES ($1::uuid,$2::uuid,'message.received','system','contact','message',$3::uuid,'{}'::jsonb)`, [eventId, tenantIds[0], randomUUID()],
    );
    await fixture.query(
      `INSERT INTO public.automation_runs (id,tenant_id,workflow_id,event_id,generation,workflow_revision,event_type,event_snapshot,workflow_snapshot,current_node_id,status,attempts)
       VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,1,1,'message.received',$5::jsonb,$6::jsonb,$7::uuid,'dead_letter',5)`,
      [runId, tenantIds[0], created.workflow.id, eventId, JSON.stringify({ schemaVersion: 1, eventId, tenantId: tenantIds[0], type: "message.received", occurredAt: new Date().toISOString(), origin: "system", actor: { type: "contact" }, entity: { type: "message", id: randomUUID() }, payload: {} }), JSON.stringify(snapshot), controlTriggerId],
    );
    await fixture.query("COMMIT");

    const runsResponse = await request(port, tokens[0]!, `/auth/automation/workflows/${created.workflow.id}/runs?dealerId=${tenantIds[0]}`); assert.equal(runsResponse.status, 200);
    const runsBody = await runsResponse.json() as { runs: Array<{ id: string; status: string }> }; assert.equal(runsBody.runs[0]?.status, "dead_letter");
    const crossTenantRuns = await request(port, tokens[1]!, `/auth/automation/workflows/${created.workflow.id}/runs?dealerId=${tenantIds[0]}`); assert.equal(crossTenantRuns.status, 403);
    const retry = await request(port, tokens[0]!, `/auth/automation/runs/${runId}/retry`, { method: "POST", body: JSON.stringify({ dealerId: tenantIds[0] }) }); assert.equal(retry.status, 200);
    assert.equal(((await retry.json()) as { run: { status: string } }).run.status, "queued");
    const requestKey = randomUUID();
    const replay = await request(port, tokens[0]!, `/auth/automation/runs/${runId}/replay`, { method: "POST", body: JSON.stringify({ dealerId: tenantIds[0], requestKey }) }); assert.equal(replay.status, 201);
    const replayBody = await replay.json() as { run: { id: string; generation: number; status: string } }; assert.equal(replayBody.run.generation, 2); assert.equal(replayBody.run.status, "queued");
    const replayDuplicate = await request(port, tokens[0]!, `/auth/automation/runs/${runId}/replay`, { method: "POST", body: JSON.stringify({ dealerId: tenantIds[0], requestKey }) }); assert.equal(replayDuplicate.status, 201);
    assert.equal(((await replayDuplicate.json()) as { run: { id: string } }).run.id, replayBody.run.id);
    const cancel = await request(port, tokens[0]!, `/auth/automation/runs/${replayBody.run.id}/cancel`, { method: "POST", body: JSON.stringify({ dealerId: tenantIds[0] }) }); assert.equal(cancel.status, 200);
    assert.equal(((await cancel.json()) as { run: { status: string } }).run.status, "cancelled");
  } finally {
    if (server) { server.closeAllConnections(); await new Promise<void>((resolve) => server!.close(() => resolve())); }
    await fixture.query("DELETE FROM public.app_sessions WHERE token_hash = ANY($1::text[])", [hashes]).catch(() => undefined);
    await fixture.query("DELETE FROM public.tenants WHERE dealer_id = ANY($1::uuid[])", [tenantIds]).catch(() => undefined);
    if (userIds.length) await fixture.query("DELETE FROM public.app_users WHERE id = ANY($1::uuid[])", [userIds]).catch(() => undefined);
    fixture.release(); await apiPool.end(); await pool.end();
  }
});
