import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import test from "node:test";
import { AutomationEngineWorker } from "./automation-engine.worker";
import { ensureAdminAuditTable } from "@/features/identity/infrastructure/persistence/postgres/admin-audit.migration";
import { ensureTenantRowLevelSecurity } from "@/features/identity/infrastructure/persistence/postgres/tenant-rls.migration";
import { ensureRuntimeRolePrivileges } from "@/infrastructure/database/runtime-role.migration";
import { ensureAutomationEventOutbox } from "@/modules/automations/infrastructure/persistence/postgres/automation-event-outbox.migration";
import { ensureAutomationWorkflows } from "@/modules/automations/infrastructure/persistence/postgres/automation-workflows.migration";
import { ensureAutomationEngine } from "@/modules/automations/infrastructure/persistence/postgres/automation-engine.migration";
import { ensureOpportunitiesTable } from "@/features/opportunities/infrastructure/persistence/postgres/opportunities.migration";

const enabled = process.env.AUTOMATION_ENGINE_E2E === "1" && Boolean(process.env.DATABASE_URL);
test(
  "automation engine executes saved graph, deduplicates runs and scopes worker claims",
  { skip: !enabled },
  async () => {
    const ssl = ["1", "true", "yes"].includes((process.env.PGSSL ?? "").toLowerCase())
      ? { rejectUnauthorized: false }
      : undefined;
    const fixturePool = new Pool({ connectionString: process.env.DATABASE_URL, ssl });
    const runtimePool = new Pool({
      connectionString: process.env.RUNTIME_DATABASE_URL ?? process.env.DATABASE_URL,
      ssl,
      ...(process.env.RUNTIME_DATABASE_URL ? {} : { options: "-c role=bdc" }),
    });
    const migrationPool = new Pool({
      connectionString: process.env.DATABASE_MIGRATION_URL ?? process.env.DATABASE_URL,
      ssl,
    });
    await ensureAdminAuditTable(migrationPool);
    await ensureAutomationEventOutbox(migrationPool);
    await ensureAutomationWorkflows(migrationPool);
    await ensureOpportunitiesTable(migrationPool);
    await ensureAutomationEngine(migrationPool);
    await ensureTenantRowLevelSecurity(migrationPool);
    await ensureRuntimeRolePrivileges(migrationPool);
    await migrationPool.end();

    const fixture = await fixturePool.connect();
    const tenantIds = [randomUUID(), randomUUID()];
    const userIds: string[] = [];
    const workflowIds = [randomUUID(), randomUUID()];
    const triggerIds = [randomUUID(), randomUUID()];
    const conditionIds = [randomUUID(), randomUUID()];
    const waitIds = [randomUUID(), randomUUID()];
    const trueEndIds = [randomUUID(), randomUUID()];
    const falseEndIds = [randomUUID(), randomUUID()];
    const eventId = randomUUID();
    const messageId = randomUUID();
    const conversationId = randomUUID();
    const contactId = randomUUID();
    const switchWorkflowId = randomUUID();
    const switchTriggerId = randomUUID();
    const switchNodeId = randomUUID();
    const switchCaseIds = [randomUUID(), randomUUID()];
    const switchEndIds = [randomUUID(), randomUUID(), randomUUID()];
    const stageWorkflowId = randomUUID();
    const stageTriggerId = randomUUID();
    const stageActionId = randomUUID();
    const stageEndId = randomUUID();
    const stageEventId = randomUUID();
    const opportunityId = randomUUID();
    const stageRunIds = [randomUUID(), randomUUID()];
    const compoundConditionIds = [randomUUID(), randomUUID()];
    const compoundFalseEndIds = [randomUUID(), randomUUID()];
    const definition = (index: number) => {
      const usesCompoundConditions = index === 0;
      const andConfig = {
        conditions: [
          { field: "message.channel", operator: "equals", value: "messenger" },
          { field: "event.origin", operator: "equals", value: "system" },
        ],
        combinator: "and",
      };
      const orConfig = {
        conditions: [
          { field: "message.channel", operator: "equals", value: "whatsapp" },
          { field: "event.origin", operator: "equals", value: "system" },
        ],
        combinator: "or",
      };
      const nodes = [
        {
          id: triggerIds[index],
          type: "trigger.event",
          position: { x: 0, y: 0 },
          config: { eventType: "message.received" },
        },
        {
          id: conditionIds[index],
          type: "condition.if",
          position: { x: 300, y: 0 },
          config: usesCompoundConditions
            ? andConfig
            : { field: "message.channel", operator: "equals", value: "messenger" },
        },
        ...(usesCompoundConditions
          ? [
              {
                id: compoundConditionIds[index],
                type: "condition.if",
                position: { x: 600, y: 0 },
                config: orConfig,
              },
            ]
          : []),
        {
          id: waitIds[index],
          type: "flow.wait",
          position: { x: 900, y: 0 },
          config: { durationSeconds: 1 },
        },
        {
          id: trueEndIds[index],
          type: "flow.end",
          position: { x: 1200, y: 0 },
          config: { outcome: "complete" },
        },
        {
          id: falseEndIds[index],
          type: "flow.end",
          position: { x: 600, y: 180 },
          config: { outcome: "stop" },
        },
        ...(usesCompoundConditions
          ? [
              {
                id: compoundFalseEndIds[index],
                type: "flow.end",
                position: { x: 600, y: 300 },
                config: { outcome: "stop" },
              },
            ]
          : []),
      ];
      const edges = [
        {
          id: randomUUID(),
          source: triggerIds[index],
          sourcePort: "next",
          target: conditionIds[index],
          targetPort: "in",
        },
        {
          id: randomUUID(),
          source: conditionIds[index],
          sourcePort: "true",
          target: usesCompoundConditions ? compoundConditionIds[index] : waitIds[index],
          targetPort: "in",
        },
        {
          id: randomUUID(),
          source: conditionIds[index],
          sourcePort: "false",
          target: falseEndIds[index],
          targetPort: "in",
        },
        ...(usesCompoundConditions
          ? [
              {
                id: randomUUID(),
                source: compoundConditionIds[index],
                sourcePort: "true",
                target: waitIds[index],
                targetPort: "in",
              },
              {
                id: randomUUID(),
                source: compoundConditionIds[index],
                sourcePort: "false",
                target: compoundFalseEndIds[index],
                targetPort: "in",
              },
            ]
          : []),
        {
          id: randomUUID(),
          source: waitIds[index],
          sourcePort: "next",
          target: trueEndIds[index],
          targetPort: "in",
        },
      ];
      return { schemaVersion: 1, name: `Engine E2E ${index + 1}`, nodes, edges };
    };
    const event = {
      schemaVersion: 1,
      eventId,
      tenantId: tenantIds[0],
      type: "message.received",
      occurredAt: "2026-11-26T14:00:00.000Z",
      origin: "system",
      actor: { type: "contact" },
      entity: { type: "message", id: messageId },
      payload: { conversationId, contactId, channel: "Messenger", senderType: "client" },
    };
    const workers: AutomationEngineWorker[] = [];
    try {
      const users = await Promise.all(
        tenantIds.map((_, index) =>
          fixturePool.query<{ id: string }>(
            "INSERT INTO public.app_users (email,display_name,account_type,status) VALUES ($1,$2,'user','active') RETURNING id::text AS id",
            [`engine-${randomUUID()}@example.test`, `Engine E2E ${index + 1}`],
          ),
        ),
      );
      userIds.push(...users.map((result) => result.rows[0]!.id));
      for (const [index, tenantId] of tenantIds.entries()) {
        await fixture.query("BEGIN");
        await fixture.query("SET LOCAL ROLE bdc");
        await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantId]);
        await fixture.query(
          "INSERT INTO public.tenants (dealer_id,dealer_name,timezone,policy_version,status,sofia_enabled,qualification_flow_enabled,qualification_signal_enabled) VALUES ($1,$2,'America/New_York','crm05e-e2e','active',false,false,false)",
          [tenantId, `Engine Dealer ${index + 1}`],
        );
        await fixture.query(
          "INSERT INTO public.user_tenant_memberships (user_id,tenant_id) VALUES ($1,$2)",
          [userIds[index], tenantId],
        );
        const graph = definition(index);
        await fixture.query(
          `INSERT INTO public.automation_workflows (id,tenant_id,name,draft_definition,draft_revision,published_definition,published_revision,created_by_user_id,updated_by_user_id)
         VALUES ($1::uuid,$2::uuid,$3,$4::jsonb,1,$4::jsonb,1,$5::uuid,$5::uuid)`,
          [workflowIds[index], tenantId, graph.name, JSON.stringify(graph), userIds[index]],
        );
        if (index === 0) {
          const switchDefinition = {
            schemaVersion: 1,
            name: "Engine Switch E2E",
            nodes: [
              {
                id: switchTriggerId,
                type: "trigger.event",
                position: { x: 0, y: 0 },
                config: { eventType: "message.received" },
              },
              {
                id: switchNodeId,
                type: "condition.switch",
                position: { x: 300, y: 0 },
                config: {
                  field: "message.channel",
                  cases: [
                    { id: switchCaseIds[0], value: "whatsapp" },
                    { id: switchCaseIds[1], value: "messenger" },
                  ],
                },
              },
              ...switchEndIds.map((id, endIndex) => ({
                id,
                type: "flow.end",
                position: { x: 600, y: endIndex * 100 },
                config: { outcome: endIndex === 2 ? "stop" : "complete" },
              })),
            ],
            edges: [
              {
                id: randomUUID(),
                source: switchTriggerId,
                sourcePort: "next",
                target: switchNodeId,
                targetPort: "in",
              },
              {
                id: randomUUID(),
                source: switchNodeId,
                sourcePort: `case:${switchCaseIds[0]}`,
                target: switchEndIds[0],
                targetPort: "in",
              },
              {
                id: randomUUID(),
                source: switchNodeId,
                sourcePort: `case:${switchCaseIds[1]}`,
                target: switchEndIds[1],
                targetPort: "in",
              },
              {
                id: randomUUID(),
                source: switchNodeId,
                sourcePort: "default",
                target: switchEndIds[2],
                targetPort: "in",
              },
            ],
          };
          await fixture.query(
            `INSERT INTO public.automation_workflows (id,tenant_id,name,draft_definition,draft_revision,published_definition,published_revision,created_by_user_id,updated_by_user_id)
           VALUES ($1::uuid,$2::uuid,$3,$4::jsonb,1,$4::jsonb,1,$5::uuid,$5::uuid)`,
            [
              switchWorkflowId,
              tenantId,
              switchDefinition.name,
              JSON.stringify(switchDefinition),
              userIds[index],
            ],
          );
          await fixture.query(
            `INSERT INTO public.automation_event_outbox (id,tenant_id,schema_version,event_type,origin,actor_type,entity_type,entity_id,payload)
           VALUES ($1::uuid,$2::uuid,1,'message.received','system','contact','message',$3::uuid,$4::jsonb)`,
            [eventId, tenantId, messageId, JSON.stringify(event.payload)],
          );
        }
        await fixture.query("COMMIT");
      }

      const stageDefinition = {
        schemaVersion: 1,
        name: "Stage action E2E",
        nodes: [
          {
            id: stageTriggerId,
            type: "trigger.event",
            position: { x: 0, y: 0 },
            config: { eventType: "opportunity.stage_changed" },
          },
          {
            id: stageActionId,
            type: "opportunity.update_stage",
            position: { x: 300, y: 0 },
            config: { stage: "won" },
          },
          {
            id: stageEndId,
            type: "flow.end",
            position: { x: 600, y: 0 },
            config: { outcome: "complete" },
          },
        ],
        edges: [
          {
            id: randomUUID(),
            source: stageTriggerId,
            sourcePort: "next",
            target: stageActionId,
            targetPort: "in",
          },
          {
            id: randomUUID(),
            source: stageActionId,
            sourcePort: "next",
            target: stageEndId,
            targetPort: "in",
          },
        ],
      };
      await fixture.query("BEGIN");
      await fixture.query("SET LOCAL ROLE bdc");
      await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantIds[0]]);
      await fixture.query(
        "INSERT INTO public.opportunities (id,tenant_id,title,contact_name,amount_cents,stage) VALUES ($1::uuid,$2::uuid,'CRM-05-F stage E2E','Synthetic QA',100000,'new')",
        [opportunityId, tenantIds[0]],
      );
      await fixture.query(
        `INSERT INTO public.automation_workflows (id,tenant_id,name,draft_definition,draft_revision,published_definition,published_revision)
       VALUES ($1::uuid,$2::uuid,$3,$4::jsonb,1,$4::jsonb,1)`,
        [stageWorkflowId, tenantIds[0], stageDefinition.name, JSON.stringify(stageDefinition)],
      );
      const stageEvent = {
        schemaVersion: 1,
        eventId: stageEventId,
        tenantId: tenantIds[0],
        type: "opportunity.stage_changed",
        occurredAt: new Date().toISOString(),
        origin: "crm",
        actor: { type: "user" },
        entity: { type: "opportunity", id: opportunityId },
        payload: { previousStage: "new", stage: "working" },
      };
      await fixture.query(
        `INSERT INTO public.automation_event_outbox (id,tenant_id,event_type,origin,actor_type,entity_type,entity_id,payload)
       VALUES ($1::uuid,$2::uuid,'opportunity.stage_changed','crm','user','opportunity',$3::uuid,$4::jsonb)`,
        [stageEventId, tenantIds[0], opportunityId, JSON.stringify(stageEvent.payload)],
      );
      await fixture.query(
        `INSERT INTO public.automation_runs (id,tenant_id,workflow_id,event_id,generation,workflow_revision,event_type,event_snapshot,workflow_snapshot,current_node_id)
       VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,1,1,'opportunity.stage_changed',$5::jsonb,$6::jsonb,$7::uuid),
             ($8::uuid,$2::uuid,$3::uuid,$4::uuid,2,1,'opportunity.stage_changed',$5::jsonb,$6::jsonb,$7::uuid)`,
        [
          stageRunIds[0],
          tenantIds[0],
          stageWorkflowId,
          stageEventId,
          JSON.stringify(stageEvent),
          JSON.stringify(stageDefinition),
          stageTriggerId,
          stageRunIds[1],
        ],
      );
      await fixture.query("COMMIT");

      await fixture.query("BEGIN");
      await fixture.query("SET LOCAL ROLE bdc");
      await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantIds[0]]);
      await fixture.query(
        `INSERT INTO public.automation_runs (tenant_id,workflow_id,event_id,generation,workflow_revision,event_type,event_snapshot,workflow_snapshot,current_node_id,attempts)
       VALUES ($1::uuid,$2::uuid,$3::uuid,2,1,'message.received',$4::jsonb,'{}'::jsonb,$5::uuid,4)`,
        [tenantIds[0], workflowIds[0], eventId, JSON.stringify(event), triggerIds[0]],
      );
      await fixture.query("COMMIT");

      const firstWorker = new AutomationEngineWorker(runtimePool, 20);
      workers.push(firstWorker);
      await firstWorker.start();
      const waitDeadline = Date.now() + 5_000;
      let paused: string | undefined;
      while (Date.now() < waitDeadline) {
        paused = await withTenant(
          runtimePool,
          tenantIds[0]!,
          async (client) =>
            (
              await client.query<{ status: string }>(
                "SELECT status FROM public.automation_runs WHERE tenant_id=$1::uuid AND workflow_id=$2::uuid AND generation=1",
                [tenantIds[0], workflowIds[0]],
              )
            ).rows[0]?.status,
        );
        if (paused === "waiting") break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.equal(paused, "waiting", "wait node must persist a waiting run before recovery");
      await firstWorker.stop();
      const restartedWorker = new AutomationEngineWorker(runtimePool, 20);
      const concurrentWorker = new AutomationEngineWorker(runtimePool, 20);
      workers.push(restartedWorker, concurrentWorker);
      await Promise.all([restartedWorker.start(), concurrentWorker.start()]);
      const deadline = Date.now() + 10_000;
      let states: Array<{ generation: number; status: string }> = [];
      let stageStates: Array<{ status: string }> = [];
      let switchStates: Array<{ status: string }> = [];
      while (Date.now() < deadline) {
        const result = await withTenant(
          runtimePool,
          tenantIds[0]!,
          async (client) =>
            (
              await client.query<{ generation: number; status: string }>(
                "SELECT generation,status FROM public.automation_runs WHERE tenant_id=$1::uuid AND workflow_id=$2::uuid ORDER BY generation",
                [tenantIds[0], workflowIds[0]],
              )
            ).rows,
        );
        states = result;
        stageStates = await withTenant(
          runtimePool,
          tenantIds[0]!,
          async (client) =>
            (
              await client.query<{ status: string }>(
                "SELECT status FROM public.automation_runs WHERE tenant_id=$1::uuid AND id=ANY($2::uuid[])",
                [tenantIds[0], stageRunIds],
              )
            ).rows,
        );
        switchStates = await withTenant(
          runtimePool,
          tenantIds[0]!,
          async (client) =>
            (
              await client.query<{ status: string }>(
                "SELECT status FROM public.automation_runs WHERE tenant_id=$1::uuid AND workflow_id=$2::uuid",
                [tenantIds[0], switchWorkflowId],
              )
            ).rows,
        );
        if (
          states.some((row) => row.generation === 1 && row.status === "succeeded") &&
          states.some((row) => row.generation === 2 && row.status === "dead_letter") &&
          stageStates.length === 2 &&
          stageStates.every((row) => row.status === "succeeded") &&
          switchStates.length === 1 &&
          switchStates[0]?.status === "succeeded"
        )
          break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await Promise.all(workers.map((worker) => worker.stop()));
      const diagnostic = await withTenant(runtimePool, tenantIds[0]!, async (client) => ({
        runs: (
          await client.query(
            "SELECT generation,status,attempts,last_error,current_node_id FROM public.automation_runs WHERE tenant_id=$1::uuid AND workflow_id=$2::uuid ORDER BY generation",
            [tenantIds[0], workflowIds[0]],
          )
        ).rows,
        event: (
          await client.query(
            "SELECT status,attempts,last_error FROM public.automation_event_outbox WHERE tenant_id=$1::uuid AND id=$2::uuid",
            [tenantIds[0], eventId],
          )
        ).rows[0],
      }));
      assert.deepEqual(
        states,
        [
          { generation: 1, status: "succeeded" },
          { generation: 2, status: "dead_letter" },
        ],
        JSON.stringify(diagnostic),
      );

      const results = await withTenant(runtimePool, tenantIds[0]!, async (client) => ({
        steps: (
          await client.query<{
            node_id: string;
            output_snapshot: Record<string, unknown> | null;
            status: string;
          }>(
            "SELECT node_id::text AS node_id,output_snapshot,status FROM public.automation_run_steps WHERE tenant_id=$1::uuid AND run_id=(SELECT id FROM public.automation_runs WHERE tenant_id=$1::uuid AND workflow_id=$2::uuid AND generation=1)",
            [tenantIds[0], workflowIds[0]],
          )
        ).rows,
        event: (
          await client.query<{ status: string; attempts: number }>(
            "SELECT status,attempts FROM public.automation_event_outbox WHERE tenant_id=$1::uuid AND id=$2::uuid",
            [tenantIds[0], eventId],
          )
        ).rows[0],
        runs: (
          await client.query<{ id: string; generation: number }>(
            "SELECT id::text AS id,generation FROM public.automation_runs WHERE tenant_id=$1::uuid AND workflow_id=$2::uuid ORDER BY generation",
            [tenantIds[0], workflowIds[0]],
          )
        ).rows,
      }));
      assert.equal(results.steps.length, 5);
      assert.ok(results.steps.every((step) => step.status === "succeeded"));
      assert.equal(
        results.steps.find((step) => step.node_id === conditionIds[0])?.output_snapshot
          ?.selectedPort,
        "true",
        "the AND group must route true when all clauses match",
      );
      assert.equal(
        results.steps.find((step) => step.node_id === compoundConditionIds[0])?.output_snapshot
          ?.selectedPort,
        "true",
        "the OR group must route true when any clause matches",
      );
      assert.deepEqual(results.event, { status: "completed", attempts: 1 });
      assert.equal(results.runs.length, 2);

      const switchResult = await withTenant(runtimePool, tenantIds[0]!, async (client) => ({
        run: (
          await client.query<{ status: string }>(
            "SELECT status FROM public.automation_runs WHERE tenant_id=$1::uuid AND workflow_id=$2::uuid",
            [tenantIds[0], switchWorkflowId],
          )
        ).rows[0],
        step: (
          await client.query<{ output_snapshot: Record<string, unknown> }>(
            "SELECT s.output_snapshot FROM public.automation_run_steps s JOIN public.automation_runs r ON r.tenant_id=s.tenant_id AND r.id=s.run_id WHERE s.tenant_id=$1::uuid AND r.workflow_id=$2::uuid AND s.node_id=$3::uuid",
            [tenantIds[0], switchWorkflowId, switchNodeId],
          )
        ).rows[0],
      }));
      assert.equal(switchResult.run?.status, "succeeded");
      assert.deepEqual(switchResult.step?.output_snapshot, {
        value: "Messenger",
        selectedPort: `case:${switchCaseIds[1]}`,
      });

      const stageResults = await withTenant(runtimePool, tenantIds[0]!, async (client) => ({
        opportunity: (
          await client.query<{ stage: string }>(
            "SELECT stage FROM public.opportunities WHERE tenant_id=$1::uuid AND id=$2::uuid",
            [tenantIds[0], opportunityId],
          )
        ).rows[0],
        runs: (
          await client.query<{ status: string }>(
            "SELECT status FROM public.automation_runs WHERE tenant_id=$1::uuid AND id=ANY($2::uuid[]) ORDER BY id",
            [tenantIds[0], stageRunIds],
          )
        ).rows,
        stepOutputs: (
          await client.query<{ output_snapshot: Record<string, unknown> }>(
            "SELECT output_snapshot FROM public.automation_run_steps WHERE tenant_id=$1::uuid AND run_id=ANY($2::uuid[]) AND node_id=$3::uuid ORDER BY run_id",
            [tenantIds[0], stageRunIds, stageActionId],
          )
        ).rows,
        auditCount: (
          await client.query<{ count: string }>(
            "SELECT count(*)::text AS count FROM public.admin_audit_events WHERE target_tenant_id=$1::uuid AND reference_id LIKE $2",
            [tenantIds[0], `automation:%:${stageActionId}`],
          )
        ).rows[0]?.count,
      }));
      assert.equal(stageResults.opportunity?.stage, "won");
      assert.equal(stageResults.runs.length, 2);
      assert.ok(stageResults.runs.every((run) => run.status === "succeeded"));
      assert.deepEqual(
        stageResults.stepOutputs.map((step) => step.output_snapshot.changed).sort(),
        [false, true],
      );
      assert.equal(
        stageResults.auditCount,
        "1",
        "the stage update and audit must remain idempotent when replayed",
      );

      const deliveryReference = `automation-provider-e2e:${stageRunIds[0]}:${stageActionId}`;
      const queuedDelivery = await withTenant(runtimePool, tenantIds[0]!, async (client) => {
        const first = await client.query<{ id: string }>(
          `INSERT INTO public.automation_message_deliveries (tenant_id,run_id,node_id,conversation_id,contact_id,channel,body,reference_key)
         VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,'messenger','Mensaje sintético de E2E',$6)
         ON CONFLICT (tenant_id,reference_key) DO NOTHING RETURNING id::text AS id`,
          [
            tenantIds[0],
            stageRunIds[0],
            stageActionId,
            conversationId,
            contactId,
            deliveryReference,
          ],
        );
        await client.query(
          `INSERT INTO public.automation_message_deliveries (tenant_id,run_id,node_id,conversation_id,contact_id,channel,body,reference_key)
         VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,'messenger','Mensaje sintético de E2E',$6)
         ON CONFLICT (tenant_id,reference_key) DO NOTHING`,
          [
            tenantIds[0],
            stageRunIds[0],
            stageActionId,
            conversationId,
            contactId,
            deliveryReference,
          ],
        );
        const claim = await client.query<{
          id: string;
          status: string;
          attempts: number;
          lock_token: string | null;
        }>(
          "SELECT id::text,status,attempts,lock_token::text FROM public.claim_automation_message_deliveries($1::uuid,100,30)",
          [tenantIds[0]],
        );
        return { inserted: first.rowCount, claim: claim.rows[0] };
      });
      assert.equal(
        queuedDelivery.inserted,
        1,
        "a repeated provider handoff reference must enqueue once",
      );
      assert.equal(queuedDelivery.claim?.status, "processing");
      assert.equal(queuedDelivery.claim?.attempts, 1);
      assert.ok(queuedDelivery.claim?.lock_token, "a claimed delivery must carry a fencing token");
      await withTenant(runtimePool, tenantIds[0]!, async (client) => {
        await client.query(
          "UPDATE public.automation_message_deliveries SET locked_at=now()-interval '1 hour' WHERE tenant_id=$1::uuid AND id=$2::uuid",
          [tenantIds[0], queuedDelivery.claim!.id],
        );
        const retried = await client.query(
          "SELECT id FROM public.claim_automation_message_deliveries($1::uuid,1,30)",
          [tenantIds[0]],
        );
        const state = await client.query<{ status: string; lock_token: string | null }>(
          "SELECT status,lock_token::text FROM public.automation_message_deliveries WHERE tenant_id=$1::uuid AND id=$2::uuid",
          [tenantIds[0], queuedDelivery.claim!.id],
        );
        assert.equal(
          retried.rowCount,
          0,
          "an expired provider call must not be resent automatically",
        );
        assert.deepEqual(state.rows[0], { status: "uncertain", lock_token: null });
        await client.query(
          "UPDATE public.automation_message_deliveries SET updated_at=now()-interval '2 minutes' WHERE tenant_id=$1::uuid AND id=$2::uuid",
          [tenantIds[0], queuedDelivery.claim!.id],
        );
        await client.query(
          `INSERT INTO public.automation_message_deliveries (tenant_id,run_id,node_id,conversation_id,contact_id,channel,body,status,reference_key)
         SELECT $1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,'messenger','Mensaje sintético de límite','sent','rate-sent:'||n FROM generate_series(1,19) n`,
          [tenantIds[0], stageRunIds[0], stageActionId, conversationId, contactId],
        );
        await client.query(
          `INSERT INTO public.automation_message_deliveries (tenant_id,run_id,node_id,conversation_id,contact_id,channel,body,reference_key)
         SELECT $1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,'messenger','Mensaje sintético pendiente','rate-pending:'||n FROM generate_series(1,3) n`,
          [tenantIds[0], stageRunIds[0], stageActionId, conversationId, contactId],
        );
      });
      const rateLimitedClaims = await Promise.all(
        [1, 2].map(() =>
          withTenant(
            runtimePool,
            tenantIds[0]!,
            async (client) =>
              (
                await client.query(
                  "SELECT id FROM public.claim_automation_message_deliveries($1::uuid,10,30)",
                  [tenantIds[0]],
                )
              ).rowCount ?? 0,
          ),
        ),
      );
      assert.equal(
        rateLimitedClaims.reduce((sum, count) => sum + count, 0),
        1,
        "concurrent claims must reserve only the single remaining per-tenant message slot",
      );
      await withTenant(runtimePool, tenantIds[0]!, async (client) => {
        await client.query(
          "UPDATE public.automation_message_deliveries SET status='failed',updated_at=now()-interval '2 minutes' WHERE tenant_id=$1::uuid AND reference_key LIKE 'rate-%'",
          [tenantIds[0]],
        );
        await client.query(
          `INSERT INTO public.automation_message_deliveries (tenant_id,run_id,node_id,conversation_id,contact_id,channel,body,reference_key)
         SELECT $1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,'messenger','Mensaje de estrés local','stress-pending:'||n FROM generate_series(1,25) n`,
          [tenantIds[0], stageRunIds[0], stageActionId, conversationId, contactId],
        );
      });
      const stressClaims = await Promise.all(
        Array.from({ length: 40 }, () =>
          withTenant(
            runtimePool,
            tenantIds[0]!,
            async (client) =>
              (
                await client.query(
                  "SELECT id FROM public.claim_automation_message_deliveries($1::uuid,10,30)",
                  [tenantIds[0]],
                )
              ).rowCount ?? 0,
          ),
        ),
      );
      assert.equal(
        stressClaims.reduce((sum, count) => sum + count, 0),
        20,
        "40 concurrent claim requests must reserve no more than the configured 20 messages per minute",
      );

      const tenantBView = await withTenant(
        runtimePool,
        tenantIds[1]!,
        async (client) =>
          (
            await client.query("SELECT id FROM public.automation_runs WHERE tenant_id=$1::uuid", [
              tenantIds[0],
            ])
          ).rowCount,
      );
      assert.equal(tenantBView, 0);
      const tenantBDeliveryView = await withTenant(
        runtimePool,
        tenantIds[1]!,
        async (client) =>
          (
            await client.query(
              "SELECT id FROM public.automation_message_deliveries WHERE tenant_id=$1::uuid",
              [tenantIds[0]],
            )
          ).rowCount,
      );
      assert.equal(tenantBDeliveryView, 0);
      const tenantBOpportunityView = await withTenant(
        runtimePool,
        tenantIds[1]!,
        async (client) =>
          (
            await client.query(
              "SELECT id FROM public.opportunities WHERE tenant_id=$1::uuid AND id=$2::uuid",
              [tenantIds[0], opportunityId],
            )
          ).rowCount,
      );
      assert.equal(tenantBOpportunityView, 0);
      await assert.rejects(
        withTenant(runtimePool, tenantIds[1]!, async (client) =>
          client.query("SELECT * FROM public.claim_automation_events($1::uuid,1,120)", [
            tenantIds[0],
          ]),
        ),
        { code: "42501" },
      );
      await assert.rejects(
        withTenant(runtimePool, tenantIds[1]!, async (client) =>
          client.query("SELECT * FROM public.claim_automation_message_deliveries($1::uuid,1,30)", [
            tenantIds[0],
          ]),
        ),
        { code: "42501" },
      );
    } finally {
      await Promise.all(workers.map((worker) => worker.stop()));
      await fixture
        .query("DELETE FROM public.tenants WHERE dealer_id=ANY($1::uuid[])", [tenantIds])
        .catch(() => undefined);
      if (userIds.length)
        await fixture
          .query("DELETE FROM public.app_users WHERE id=ANY($1::uuid[])", [userIds])
          .catch(() => undefined);
      fixture.release();
      await runtimePool.end();
      await fixturePool.end();
    }
  },
);

async function withTenant<T>(
  pool: Pool,
  tenantId: string,
  action: (client: import("pg").PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id',$1,true)", [tenantId]);
    const value = await action(client);
    await client.query("COMMIT");
    return value;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
