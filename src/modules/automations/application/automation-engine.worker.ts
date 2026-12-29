import { workflowAuthority } from "@/modules/automations/migration/workflow-authority";
import type { Pool, PoolClient } from "pg";
import { safeErrorLabel } from "@/infrastructure/logging/safe-error";
import {
  calculateAutomationBackoff,
  evaluateAutomationCondition,
  evaluateAutomationSwitch,
  findAutomationNextNode,
  findAutomationNode,
  automationRunStartNode,
} from "@/modules/automations/domain/automation-engine";
import {
  parseAutomationEvent,
  type AutomationEvent,
} from "@/modules/automations/domain/automation-event";
import {
  validateAutomationWorkflowDefinition,
  type AutomationWorkflowDefinition,
  type AutomationWorkflowNode,
} from "@/modules/automations/domain/automation-workflow";

type EventRow = {
  id: string;
  tenant_id: string;
  schema_version: number;
  event_type: string;
  occurred_at: Date | string;
  origin: string;
  actor_type: string;
  actor_id: string | null;
  entity_type: string;
  entity_id: string;
  payload: unknown;
  attempts: number;
  lock_token: string;
};
type WorkflowRow = { id: string; published_definition: unknown; published_revision: number };
type RunRow = {
  id: string;
  tenant_id: string;
  workflow_id: string;
  workflow_revision: number;
  event_type: string;
  event_snapshot: unknown;
  workflow_snapshot: unknown;
  current_node_id: string | null;
  attempts: number;
  lock_token: string;
};
type IntentClassifier = (input: {
  question: string;
  messages: Array<{ direction: "inbound" | "outbound"; content: string }>;
}) => Promise<{ matched: boolean; confidence: number }>;

const BATCH_SIZE = 25;
const TENANT_CONCURRENCY = 3;
const LEASE_SECONDS = 120;
const MAX_ATTEMPTS = 5;

export class AutomationEngineWorker {
  private timer: NodeJS.Timeout | undefined;
  private activePoll: Promise<void> | undefined;
  private stopped = true;

  constructor(
    private readonly pool: Pool,
    private readonly pollMs = 1000,
    private readonly intentClassifier?: IntentClassifier,
    private readonly messageDeliveryEnabled = false,
    private readonly webhookDeliveryEnabled = false,
  ) {}

  async start(): Promise<void> {
    if (!this.stopped) return;
    this.stopped = false;
    void this.runOnce().catch((error) =>
      console.error("[Automations] worker poll failed", safeError(error)),
    );
    this.timer = setInterval(() => {
      void this.runOnce().catch((error) =>
        console.error("[Automations] worker poll failed", safeError(error)),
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
      "SELECT tenant_id::text AS tenant_id FROM public.list_automation_tenant_ids() AS tenants(tenant_id)",
    );
    const remaining = [...tenants.rows];
    const workers = Array.from(
      { length: Math.min(TENANT_CONCURRENCY, remaining.length) },
      async () => {
        while (!this.stopped) {
          const next = remaining.shift();
          if (!next) return;
          await this.processTenantQueue(next.tenant_id);
        }
      },
    );
    const settled = await Promise.allSettled(workers);
    const rejected = settled.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (rejected) throw rejected.reason;
  }

  private async processTenantQueue(tenantId: string): Promise<void> {
    const claimedEvents = await this.withTenant(
      tenantId,
      async (client) =>
        (
          await client.query<EventRow>(
            "SELECT * FROM public.claim_automation_events($1::uuid,$2::integer,$3::integer)",
            [tenantId, BATCH_SIZE, LEASE_SECONDS],
          )
        ).rows,
    );
    for (const event of claimedEvents) await this.dispatchEvent(event);

    const claimedRuns = await this.withTenant(
      tenantId,
      async (client) =>
        (
          await client.query<RunRow>(
            "SELECT * FROM public.claim_automation_runs($1::uuid,$2::integer,$3::integer)",
            [tenantId, BATCH_SIZE, LEASE_SECONDS],
          )
        ).rows,
    );
    for (const run of claimedRuns) await this.executeRun(run);
  }

  private async dispatchEvent(row: EventRow): Promise<void> {
    try {
      const event = parseAutomationEvent({
        schemaVersion: row.schema_version,
        eventId: row.id,
        tenantId: row.tenant_id,
        type: row.event_type,
        occurredAt: new Date(row.occurred_at).toISOString(),
        origin: row.origin,
        actor: { type: row.actor_type, ...(row.actor_id ? { id: row.actor_id } : {}) },
        entity: { type: row.entity_type, id: row.entity_id },
        payload: row.payload,
      });
      await this.withTenant(row.tenant_id, async (client) => {
        const workflows = await client.query<WorkflowRow>(
          `SELECT id::text AS id,published_definition,published_revision FROM public.automation_workflows
            WHERE tenant_id=$1::uuid AND published_definition IS NOT NULL AND published_revision IS NOT NULL
              AND NOT EXISTS(SELECT 1 FROM public.workflow_migration_items mi WHERE mi.tenant_id=automation_workflows.tenant_id AND mi.workflow_id=automation_workflows.id)`,
          [row.tenant_id],
        );
        for (const workflow of workflows.rows) {
          const definition = workflowDefinition(workflow.published_definition);
          const issues = validateAutomationWorkflowDefinition(definition);
          if (issues.length)
            throw new Error("La versión publicada no pasa la validación del motor.");
          const startNodeId = automationRunStartNode(definition, event.type);
          if (!startNodeId) continue;
          await client.query(
            `INSERT INTO public.automation_runs (tenant_id,workflow_id,event_id,workflow_revision,event_type,event_snapshot,workflow_snapshot,current_node_id)
             VALUES ($1::uuid,$2::uuid,$3::uuid,$4,$5,$6::jsonb,$7::jsonb,$8::uuid)
             ON CONFLICT (tenant_id,workflow_id,event_id,generation) DO NOTHING`,
            [
              row.tenant_id,
              workflow.id,
              row.id,
              workflow.published_revision,
              event.type,
              JSON.stringify(event),
              JSON.stringify(definition),
              startNodeId,
            ],
          );
        }
        if (this.webhookDeliveryEnabled) {
          await client.query(
            `INSERT INTO public.automation_webhook_deliveries (tenant_id,event_id,event_type,event_snapshot)
             VALUES ($1::uuid,$2::uuid,$3,$4::jsonb) ON CONFLICT (tenant_id,event_id) DO NOTHING`,
            [row.tenant_id, row.id, event.type, JSON.stringify(event)],
          );
        }
        const completed = await client.query(
          `UPDATE public.automation_event_outbox SET status='completed',dispatched_at=now(),locked_at=NULL,lock_token=NULL,last_error=NULL
            WHERE tenant_id=$1::uuid AND id=$2::uuid AND status='processing' AND lock_token=$3::uuid`,
          [row.tenant_id, row.id, row.lock_token],
        );
        if (completed.rowCount !== 1) throw new Error("Se perdió el lease del evento.");
      });
    } catch (error) {
      await this.failEvent(row, safeError(error));
    }
  }

  private async failEvent(row: EventRow, message: string): Promise<void> {
    const terminal = row.attempts >= MAX_ATTEMPTS;
    const delaySeconds = calculateAutomationBackoff(row.attempts);
    await this.withTenant(row.tenant_id, async (client) => {
      await client.query(
        `UPDATE public.automation_event_outbox SET status=$4,
           available_at=CASE WHEN $4='failed' THEN available_at ELSE now()+make_interval(secs=>$5) END,
           lock_token=NULL,locked_at=NULL,dispatched_at=CASE WHEN $4='failed' THEN now() ELSE dispatched_at END,last_error=$6
         WHERE tenant_id=$1::uuid AND id=$2::uuid AND status='processing' AND lock_token=$3::uuid`,
        [
          row.tenant_id,
          row.id,
          row.lock_token,
          terminal ? "failed" : "pending",
          delaySeconds,
          message,
        ],
      );
    });
  }

  private async executeRun(claim: RunRow): Promise<void> {
    try {
      const claimedDefinition = workflowDefinition(claim.workflow_snapshot);
      const claimedEvent = parseAutomationEvent(claim.event_snapshot);
      if (claim.current_node_id) {
        const claimedNode = findAutomationNode(claimedDefinition, claim.current_node_id);
        if (claimedNode.type === "conversation.classify_intent") {
          await this.executeIntentClassificationNode(
            claim,
            claimedEvent,
            claimedDefinition,
            claimedNode,
          );
          return;
        }
      }
      await this.withTenant(claim.tenant_id, async (client) => {
        if (
          !(await workflowAuthority(
            client,
            claim.tenant_id,
            claim.workflow_id,
            claim.workflow_revision,
            claimedEvent,
          ))
        ) {
          await client.query(
            "UPDATE public.automation_runs SET status='cancelled',lock_token=NULL,locked_at=NULL,finished_at=now(),last_error='workflow_authority_blocked' WHERE tenant_id=$1 AND id=$2 AND status='running' AND lock_token=$3",
            [claim.tenant_id, claim.id, claim.lock_token],
          );
          return;
        }
        const locked = await client.query<RunRow>(
          `SELECT id::text AS id,tenant_id::text AS tenant_id,workflow_id::text AS workflow_id,workflow_revision,event_type,
                  event_snapshot,workflow_snapshot,current_node_id::text AS current_node_id,attempts,lock_token::text AS lock_token
             FROM public.automation_runs WHERE tenant_id=$1::uuid AND id=$2::uuid AND status='running' AND lock_token=$3::uuid FOR UPDATE`,
          [claim.tenant_id, claim.id, claim.lock_token],
        );
        const run = locked.rows[0];
        if (!run) return;
        if (!run.current_node_id) throw new Error("La ejecución no tiene un nodo actual.");
        const event = parseAutomationEvent(run.event_snapshot);
        const definition = workflowDefinition(run.workflow_snapshot);
        const issues = validateAutomationWorkflowDefinition(definition);
        if (issues.length)
          throw new Error("La definición guardada de esta ejecución no es válida.");
        const node = findAutomationNode(definition, run.current_node_id);
        const result =
          node.type === "opportunity.update_stage"
            ? await executeOpportunityStageNode(
                client,
                run.tenant_id,
                run.id,
                event,
                definition,
                node,
              )
            : node.type === "contact.manage_tag"
              ? await executeContactTagNode(client, run.tenant_id, run.id, event, definition, node)
              : node.type === "contact.update_field"
                ? await executeContactFieldNode(
                    client,
                    run.tenant_id,
                    run.id,
                    event,
                    definition,
                    node,
                  )
                : node.type === "opportunity.assign"
                  ? await executeOpportunityAssignmentNode(
                      client,
                      run.tenant_id,
                      run.id,
                      event,
                      definition,
                      node,
                    )
                  : node.type === "appointment.update_status"
                    ? await executeAppointmentStatusNode(
                        client,
                        run.tenant_id,
                        run.id,
                        event,
                        definition,
                        node,
                      )
                    : node.type === "conversation.assign"
                      ? await executeConversationAssignmentNode(
                          client,
                          run.tenant_id,
                          run.id,
                          event,
                          definition,
                          node,
                        )
                      : node.type === "conversation.assign_round_robin"
                        ? await executeRoundRobinAssignmentNode(
                            client,
                            run.tenant_id,
                            run.workflow_id,
                            run.id,
                            event,
                            definition,
                            node,
                          )
                        : node.type === "conversation.update_read_status"
                          ? await executeConversationReadStatusNode(
                              client,
                              run.tenant_id,
                              run.id,
                              event,
                              definition,
                              node,
                            )
                          : node.type === "task.create"
                            ? await executeCreateTaskNode(
                                client,
                                run.tenant_id,
                                run.id,
                                event,
                                definition,
                                node,
                              )
                            : node.type === "notification.create"
                              ? await executeCreateNotificationNode(
                                  client,
                                  run.tenant_id,
                                  run.id,
                                  definition,
                                  node,
                                )
                              : node.type === "message.send"
                                ? await executeMessageDeliveryNode(
                                    client,
                                    run.tenant_id,
                                    run.id,
                                    event,
                                    definition,
                                    node,
                                    this.messageDeliveryEnabled,
                                  )
                                : node.type === "conversation.evaluate_messages"
                                  ? await executeMessageSearchNode(
                                      client,
                                      run.tenant_id,
                                      event,
                                      definition,
                                      node,
                                    )
                                  : node.type === "conversation.classify_intent"
                                    ? (() => {
                                        throw new Error(
                                          "La clasificación IA debe ejecutarse fuera de la transacción de persistencia.",
                                        );
                                      })()
                                    : executeControlNode(event, definition, node);
        const stepInput = {
          eventId: event.eventId,
          eventType: event.type,
          nodeId: node.id,
          ...(node.type === "opportunity.update_stage" ? { stage: node.config.stage } : {}),
          ...(node.type === "appointment.update_status" ? { status: node.config.status } : {}),
          ...(node.type === "contact.manage_tag" ? node.config : {}),
          ...(node.type === "contact.update_field" ? { field: node.config.field } : {}),
          ...(node.type === "conversation.assign" || node.type === "opportunity.assign"
            ? { assignedUserId: node.config.assignedUserId }
            : {}),
          ...(node.type === "conversation.assign_round_robin"
            ? { advisorIds: node.config.advisorIds }
            : {}),
          ...(node.type === "conversation.update_read_status"
            ? { isRead: node.config.isRead }
            : {}),
          ...(node.type === "task.create"
            ? {
                title: node.config.title,
                assignedUserId: node.config.assignedUserId,
                dueInHours: node.config.dueInHours,
              }
            : {}),
          ...(node.type === "notification.create"
            ? {
                recipientUserId: node.config.recipientUserId,
                titleLength: node.config.title.length,
                bodyLength: node.config.body.length,
              }
            : {}),
          ...(node.type === "message.send"
            ? {
                channel: event.type === "message.received" ? event.payload.channel : "unknown",
                bodyLength: node.config.body.length,
                delivery: "meta",
              }
            : {}),
        };
        await client.query(
          `INSERT INTO public.automation_run_steps (tenant_id,run_id,node_id,node_type,status,attempts,input_snapshot,output_snapshot,started_at,finished_at)
           VALUES ($1::uuid,$2::uuid,$3::uuid,$4,'succeeded',1,$5::jsonb,$6::jsonb,now(),now())
           ON CONFLICT (tenant_id,run_id,node_id) DO UPDATE SET node_type=EXCLUDED.node_type,status='succeeded',
             attempts=automation_run_steps.attempts+1,input_snapshot=EXCLUDED.input_snapshot,output_snapshot=EXCLUDED.output_snapshot,
             error_message=NULL,started_at=now(),finished_at=now()`,
          [
            run.tenant_id,
            run.id,
            node.id,
            node.type,
            JSON.stringify(stepInput),
            JSON.stringify(result.output),
          ],
        );
        if (result.finished) {
          await client.query(
            `UPDATE public.automation_runs SET status='succeeded',current_node_id=NULL,attempts=0,lock_token=NULL,locked_at=NULL,
                    last_error=NULL,finished_at=now(),updated_at=now()
              WHERE tenant_id=$1::uuid AND id=$2::uuid AND status='running' AND lock_token=$3::uuid`,
            [run.tenant_id, run.id, run.lock_token],
          );
        } else {
          await client.query(
            `UPDATE public.automation_runs SET status=CASE WHEN $5::integer IS NULL THEN 'queued' ELSE 'waiting' END,
                    current_node_id=$4::uuid,attempts=0,
                    available_at=CASE WHEN $5::integer IS NULL THEN now() ELSE now()+make_interval(secs=>$5) END,
                    lock_token=NULL,locked_at=NULL,last_error=NULL,updated_at=now()
              WHERE tenant_id=$1::uuid AND id=$2::uuid AND status='running' AND lock_token=$3::uuid`,
            [run.tenant_id, run.id, run.lock_token, result.nextNodeId, result.waitSeconds ?? null],
          );
        }
      });
    } catch (error) {
      await this.failRun(claim, safeError(error));
    }
  }

  private async executeIntentClassificationNode(
    claim: RunRow,
    event: AutomationEvent,
    definition: AutomationWorkflowDefinition,
    node: Extract<AutomationWorkflowNode, { type: "conversation.classify_intent" }>,
  ): Promise<void> {
    const permitted = await this.withTenant(claim.tenant_id, async (client) => {
      if (
        await workflowAuthority(client, claim.tenant_id, claim.workflow_id, claim.workflow_revision)
      )
        return true;
      await client.query(
        "UPDATE public.automation_runs SET status='cancelled',lock_token=NULL,locked_at=NULL,finished_at=now(),last_error='qa_migration_no_model' WHERE tenant_id=$1 AND id=$2 AND status='running' AND lock_token=$3",
        [claim.tenant_id, claim.id, claim.lock_token],
      );
      return false;
    });
    if (!permitted) return;
    if (!this.intentClassifier)
      throw new Error("La clasificación IA está deshabilitada para este entorno.");
    const conversationId =
      event.entity.type === "conversation"
        ? event.entity.id
        : event.entity.type === "message" &&
            (event.type === "message.received" || event.type === "message.sent")
          ? event.payload.conversationId
          : undefined;
    if (!conversationId)
      throw new Error("La clasificación requiere una conversación de origen válida.");

    const messages = await this.withTenant(claim.tenant_id, async (client) => {
      const conversation = await client.query(
        "SELECT 1 FROM public.conversations WHERE tenant_id=$1::uuid AND id=$2::uuid",
        [claim.tenant_id, conversationId],
      );
      if (conversation.rowCount !== 1)
        throw new Error("No encontramos la conversación dentro del dealer del workflow.");
      const result = await client.query<{ direction: "inbound" | "outbound"; content: string }>(
        `SELECT direction,content FROM public.messages
          WHERE tenant_id=$1::uuid AND conversation_id=$2::uuid
            AND (direction='inbound' OR (direction='outbound' AND status='sent'))
          ORDER BY created_at DESC,id DESC LIMIT $3::integer`,
        [claim.tenant_id, conversationId, node.config.maxMessages],
      );
      let remainingCharacters = 4000;
      return result.rows.reverse().flatMap((message) => {
        if (remainingCharacters <= 0) return [];
        const content = message.content.slice(0, remainingCharacters);
        remainingCharacters -= content.length;
        return [{ direction: message.direction, content }];
      });
    });
    const classified = await this.intentClassifier({
      question: node.config.question.trim(),
      messages,
    });
    const selectedPort = classified.matched ? "true" : "false";
    const nextNodeId = findAutomationNextNode(definition, node.id, selectedPort);

    // Store only bounded metadata and the classification; message text never enters the run log.
    await this.withTenant(claim.tenant_id, async (client) => {
      const locked = await client.query(
        `SELECT 1 FROM public.automation_runs WHERE tenant_id=$1::uuid AND id=$2::uuid
          AND status='running' AND lock_token=$3::uuid FOR UPDATE`,
        [claim.tenant_id, claim.id, claim.lock_token],
      );
      if (locked.rowCount !== 1) throw new Error("Se perdió el lease de la ejecución.");
      await client.query(
        `INSERT INTO public.automation_run_steps (tenant_id,run_id,node_id,node_type,status,attempts,input_snapshot,output_snapshot,started_at,finished_at)
         VALUES ($1::uuid,$2::uuid,$3::uuid,'conversation.classify_intent','succeeded',1,$4::jsonb,$5::jsonb,now(),now())
         ON CONFLICT (tenant_id,run_id,node_id) DO UPDATE SET node_type=EXCLUDED.node_type,status='succeeded',
           attempts=automation_run_steps.attempts+1,input_snapshot=EXCLUDED.input_snapshot,output_snapshot=EXCLUDED.output_snapshot,
           error_message=NULL,started_at=now(),finished_at=now()`,
        [
          claim.tenant_id,
          claim.id,
          node.id,
          JSON.stringify({
            eventId: event.eventId,
            eventType: event.type,
            nodeId: node.id,
            question: node.config.question.trim(),
            inspectedCount: messages.length,
          }),
          JSON.stringify({
            matched: classified.matched,
            confidence: classified.confidence,
            selectedPort,
            inspectedCount: messages.length,
          }),
        ],
      );
      if (nextNodeId) {
        await client.query(
          `UPDATE public.automation_runs SET status='queued',current_node_id=$4::uuid,attempts=0,available_at=now(),
             lock_token=NULL,locked_at=NULL,last_error=NULL,updated_at=now()
           WHERE tenant_id=$1::uuid AND id=$2::uuid AND status='running' AND lock_token=$3::uuid`,
          [claim.tenant_id, claim.id, claim.lock_token, nextNodeId],
        );
      } else {
        await client.query(
          `UPDATE public.automation_runs SET status='succeeded',current_node_id=NULL,attempts=0,lock_token=NULL,
             locked_at=NULL,last_error=NULL,finished_at=now(),updated_at=now()
           WHERE tenant_id=$1::uuid AND id=$2::uuid AND status='running' AND lock_token=$3::uuid`,
          [claim.tenant_id, claim.id, claim.lock_token],
        );
      }
    });
  }

  private async failRun(run: RunRow, message: string): Promise<void> {
    await this.withTenant(run.tenant_id, async (client) => {
      const attempts = run.attempts + 1;
      const terminal = attempts >= MAX_ATTEMPTS;
      if (run.current_node_id) {
        await client.query(
          `INSERT INTO public.automation_run_steps (tenant_id,run_id,node_id,node_type,status,attempts,input_snapshot,error_message,started_at,finished_at)
           VALUES ($1::uuid,$2::uuid,$3::uuid,'unknown','failed',1,'{}'::jsonb,$4,now(),now())
           ON CONFLICT (tenant_id,run_id,node_id) DO UPDATE SET status='failed',attempts=automation_run_steps.attempts+1,
             error_message=EXCLUDED.error_message,started_at=now(),finished_at=now()`,
          [run.tenant_id, run.id, run.current_node_id, message],
        );
      }
      await client.query(
        `UPDATE public.automation_runs SET status=$4,attempts=$5,available_at=CASE WHEN $4='dead_letter' THEN available_at ELSE now()+make_interval(secs=>$6) END,
                lock_token=NULL,locked_at=NULL,last_error=$7,finished_at=CASE WHEN $4='dead_letter' THEN now() ELSE NULL END,updated_at=now()
          WHERE tenant_id=$1::uuid AND id=$2::uuid AND status='running' AND lock_token=$3::uuid`,
        [
          run.tenant_id,
          run.id,
          run.lock_token,
          terminal ? "dead_letter" : "queued",
          attempts,
          calculateAutomationBackoff(attempts),
          message,
        ],
      );
    });
  }

  private async withTenant<T>(
    tenantId: string,
    work: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id',$1,true)", [tenantId]);
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}

function workflowDefinition(value: unknown): AutomationWorkflowDefinition {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("La definición del workflow no es un objeto.");
  return value as AutomationWorkflowDefinition;
}

function executeControlNode(
  event: AutomationEvent,
  definition: AutomationWorkflowDefinition,
  node: Exclude<
    AutomationWorkflowNode,
    {
      type:
        | "conversation.evaluate_messages"
        | "conversation.classify_intent"
        | "opportunity.update_stage"
        | "opportunity.assign"
        | "appointment.update_status"
        | "contact.manage_tag"
        | "contact.update_field"
        | "conversation.assign"
        | "conversation.assign_round_robin"
        | "conversation.update_read_status"
        | "task.create"
        | "notification.create"
        | "message.send";
    }
  >,
): {
  nextNodeId?: string;
  finished: boolean;
  waitSeconds?: number;
  output: Record<string, unknown>;
} {
  if (node.type === "trigger.event") {
    if (node.config.eventType !== event.type)
      throw new Error("El trigger no coincide con el evento de entrada.");
    return {
      nextNodeId: findAutomationNextNode(definition, node.id, "next"),
      finished: false,
      output: { acceptedEventId: event.eventId },
    };
  }
  if (node.type === "condition.if") {
    const condition = evaluateAutomationCondition(event, node);
    const port = condition.matched ? "true" : "false";
    return {
      nextNodeId: findAutomationNextNode(definition, node.id, port),
      finished: false,
      output: { matched: condition.matched, value: condition.value, selectedPort: port },
    };
  }
  if (node.type === "condition.switch") {
    const selection = evaluateAutomationSwitch(event, node);
    return {
      nextNodeId: findAutomationNextNode(definition, node.id, selection.port),
      finished: false,
      output: { value: selection.value, selectedPort: selection.port },
    };
  }
  if (node.type === "flow.wait")
    return {
      nextNodeId: findAutomationNextNode(definition, node.id, "next"),
      finished: false,
      waitSeconds: node.config.durationSeconds,
      output: { waitSeconds: node.config.durationSeconds },
    };
  return { finished: true, output: { outcome: node.config.outcome } };
}

async function executeMessageSearchNode(
  client: PoolClient,
  tenantId: string,
  event: AutomationEvent,
  definition: AutomationWorkflowDefinition,
  node: Extract<AutomationWorkflowNode, { type: "conversation.evaluate_messages" }>,
): Promise<{
  nextNodeId: string;
  finished: false;
  waitSeconds?: undefined;
  output: Record<string, unknown>;
}> {
  const conversationId =
    event.entity.type === "conversation"
      ? event.entity.id
      : event.entity.type === "message" &&
          (event.type === "message.received" || event.type === "message.sent")
        ? event.payload.conversationId
        : undefined;
  if (!conversationId) throw new Error("La evaluación requiere una conversación de origen válida.");
  const conversation = await client.query(
    "SELECT 1 FROM public.conversations WHERE tenant_id=$1::uuid AND id=$2::uuid",
    [tenantId, conversationId],
  );
  if (conversation.rowCount !== 1)
    throw new Error("No encontramos la conversación dentro del dealer del workflow.");
  const maxMessages = node.config.source === "latest" ? 1 : node.config.maxMessages;
  const result = await client.query<{ inspected_count: number; matching_count: number }>(
    `WITH recent_messages AS (
       SELECT content FROM public.messages
        WHERE tenant_id=$1::uuid AND conversation_id=$2::uuid
          AND (direction='inbound' OR (direction='outbound' AND status='sent'))
        ORDER BY created_at DESC,id DESC LIMIT $3::integer
     )
     SELECT COUNT(*)::integer AS inspected_count,
            COUNT(*) FILTER (WHERE position(lower($4::text) in lower(content)) > 0)::integer AS matching_count
       FROM recent_messages`,
    [tenantId, conversationId, maxMessages, node.config.text.trim()],
  );
  const inspectedCount = result.rows[0]?.inspected_count ?? 0;
  const matchingCount = result.rows[0]?.matching_count ?? 0;
  const hasMessages = inspectedCount > 0;
  const matched =
    hasMessages && (node.config.operator === "contains" ? matchingCount > 0 : matchingCount === 0);
  const selectedPort = matched ? "true" : "false";
  return {
    nextNodeId: findAutomationNextNode(definition, node.id, selectedPort),
    finished: false,
    output: { matched, inspectedCount, matchingCount, selectedPort },
  };
}

async function executeContactTagNode(
  client: PoolClient,
  tenantId: string,
  runId: string,
  event: AutomationEvent,
  definition: AutomationWorkflowDefinition,
  node: Extract<AutomationWorkflowNode, { type: "contact.manage_tag" }>,
): Promise<{
  nextNodeId?: string;
  finished: false;
  waitSeconds?: undefined;
  output: Record<string, unknown>;
}> {
  if (event.entity.type !== "contact") throw new Error("El nodo requiere un evento de contacto.");
  const tag = node.config.tag.trim().toLocaleLowerCase("es");
  const current = await client.query<{ tags: string[] }>(
    "SELECT tags FROM public.contacts WHERE tenant_id=$1::uuid AND id=$2::uuid FOR UPDATE",
    [tenantId, event.entity.id],
  );
  if (!current.rows[0])
    throw new Error("No encontramos el contacto dentro del dealer del workflow.");
  const tags = current.rows[0].tags ?? [];
  const hasTag = tags.some((existing) => existing.toLocaleLowerCase("es") === tag);
  const changed = node.config.action === "add" ? !hasTag : hasTag;
  const nextTags = changed
    ? node.config.action === "add"
      ? [...tags, tag]
      : tags.filter((existing) => existing.toLocaleLowerCase("es") !== tag)
    : tags;
  if (changed) {
    await client.query("SELECT set_config('app.automation_origin','system',true)");
    await client.query(
      "UPDATE public.contacts SET tags=$3::text[],updated_at=now() WHERE tenant_id=$1::uuid AND id=$2::uuid",
      [tenantId, event.entity.id, nextTags],
    );
    const dealer = await client.query<{ dealer_name: string }>(
      "SELECT dealer_name FROM public.tenants WHERE dealer_id=$1::uuid",
      [tenantId],
    );
    await client.query(
      `INSERT INTO public.admin_audit_events
         (actor_user_id,actor_email,actor_name,target_tenant_id,dealer_name,category,action,outcome,summary,reference_id,entity_id)
       VALUES (NULL,'automation@system.local','Automatización HGS CRM',$1::uuid,$2,'contacts',$3,'success',$4,$5,$6)`,
      [
        tenantId,
        dealer.rows[0]?.dealer_name ?? null,
        node.config.action === "add"
          ? "contact.tag_added_by_automation"
          : "contact.tag_removed_by_automation",
        `La automatización ${node.config.action === "add" ? "añadió" : "quitó"} la etiqueta ${tag}.`,
        `automation:${runId}:${node.id}`,
        event.entity.id,
      ],
    );
  }
  return {
    nextNodeId: findAutomationNextNode(definition, node.id, "next"),
    finished: false,
    output: {
      contactId: event.entity.id,
      action: node.config.action,
      tag,
      changed,
      tags: nextTags,
    },
  };
}

async function executeContactFieldNode(
  client: PoolClient,
  tenantId: string,
  runId: string,
  event: AutomationEvent,
  definition: AutomationWorkflowDefinition,
  node: Extract<AutomationWorkflowNode, { type: "contact.update_field" }>,
): Promise<{
  nextNodeId?: string;
  finished: false;
  waitSeconds?: undefined;
  output: Record<string, unknown>;
}> {
  if (event.entity.type !== "contact") throw new Error("El nodo requiere un evento de contacto.");
  const value = node.config.value.trim();
  const normalizedValue = node.config.field === "preferredLanguage" ? value.toLowerCase() : value;
  const selected = await client.query<{ displayName: string | null; preferredLanguage: string }>(
    'SELECT display_name AS "displayName", preferred_language AS "preferredLanguage" FROM public.contacts WHERE tenant_id=$1::uuid AND id=$2::uuid FOR UPDATE',
    [tenantId, event.entity.id],
  );
  const contact = selected.rows[0];
  if (!contact) throw new Error("No encontramos el contacto dentro del dealer del workflow.");
  const previousValue =
    node.config.field === "displayName" ? contact.displayName : contact.preferredLanguage;
  const changed = previousValue !== normalizedValue;
  if (changed) {
    await client.query("SELECT set_config('app.automation_origin','system',true)");
    if (node.config.field === "displayName") {
      await client.query(
        "UPDATE public.contacts SET display_name=$3,updated_at=now() WHERE tenant_id=$1::uuid AND id=$2::uuid AND display_name IS DISTINCT FROM $3",
        [tenantId, event.entity.id, normalizedValue],
      );
    } else {
      await client.query(
        "UPDATE public.contacts SET preferred_language=$3,updated_at=now() WHERE tenant_id=$1::uuid AND id=$2::uuid AND preferred_language IS DISTINCT FROM $3",
        [tenantId, event.entity.id, normalizedValue],
      );
    }
    const dealer = await client.query<{ dealer_name: string }>(
      "SELECT dealer_name FROM public.tenants WHERE dealer_id=$1::uuid",
      [tenantId],
    );
    await client.query(
      `INSERT INTO public.admin_audit_events
         (actor_user_id,actor_email,actor_name,target_tenant_id,dealer_name,category,action,outcome,summary,reference_id,entity_id)
       VALUES (NULL,'automation@system.local','Automatización HGS CRM',$1::uuid,$2,'contacts','contact.field_updated_by_automation','success',$3,$4,$5)`,
      [
        tenantId,
        dealer.rows[0]?.dealer_name ?? null,
        `La automatización actualizó el campo ${node.config.field} del contacto.`,
        `automation:${runId}:${node.id}`,
        event.entity.id,
      ],
    );
  }
  return {
    nextNodeId: findAutomationNextNode(definition, node.id, "next"),
    finished: false,
    output: { contactId: event.entity.id, field: node.config.field, changed },
  };
}

async function executeOpportunityStageNode(
  client: PoolClient,
  tenantId: string,
  runId: string,
  event: AutomationEvent,
  definition: AutomationWorkflowDefinition,
  node: Extract<AutomationWorkflowNode, { type: "opportunity.update_stage" }>,
): Promise<{
  nextNodeId?: string;
  finished: false;
  waitSeconds?: undefined;
  output: Record<string, unknown>;
}> {
  if (event.entity.type !== "opportunity")
    throw new Error("El nodo requiere un evento de oportunidad.");
  const current = await client.query<{ title: string; stage: string }>(
    "SELECT title,stage FROM public.opportunities WHERE tenant_id=$1::uuid AND id=$2::uuid FOR UPDATE",
    [tenantId, event.entity.id],
  );
  const opportunity = current.rows[0];
  if (!opportunity)
    throw new Error("No encontramos la oportunidad dentro del dealer del workflow.");

  const changed = opportunity.stage !== node.config.stage;
  if (changed) {
    await client.query("SELECT set_config('app.automation_origin','system',true)");
    await client.query(
      "UPDATE public.opportunities SET stage=$3,updated_at=now() WHERE tenant_id=$1::uuid AND id=$2::uuid",
      [tenantId, event.entity.id, node.config.stage],
    );
    const dealer = await client.query<{ dealer_name: string }>(
      "SELECT dealer_name FROM public.tenants WHERE dealer_id=$1::uuid",
      [tenantId],
    );
    await client.query(
      `INSERT INTO public.admin_audit_events
         (actor_user_id,actor_email,actor_name,target_tenant_id,dealer_name,category,action,outcome,summary,reference_id,entity_id)
       VALUES (NULL,'automation@system.local','Automatización HGS CRM',$1::uuid,$2,'opportunities',
               'opportunity.stage_changed_by_automation','success',$3,$4,$5)`,
      [
        tenantId,
        dealer.rows[0]?.dealer_name ?? null,
        `La automatización cambió ${opportunity.title} a ${node.config.stage}.`,
        `automation:${runId}:${node.id}`,
        event.entity.id,
      ],
    );
  }

  return {
    nextNodeId: findAutomationNextNode(definition, node.id, "next"),
    finished: false,
    output: {
      opportunityId: event.entity.id,
      previousStage: opportunity.stage,
      stage: node.config.stage,
      changed,
    },
  };
}

async function executeAppointmentStatusNode(
  client: PoolClient,
  tenantId: string,
  runId: string,
  event: AutomationEvent,
  definition: AutomationWorkflowDefinition,
  node: Extract<AutomationWorkflowNode, { type: "appointment.update_status" }>,
): Promise<{
  nextNodeId?: string;
  finished: false;
  waitSeconds?: undefined;
  output: Record<string, unknown>;
}> {
  if (event.entity.type !== "appointment") throw new Error("El nodo requiere un evento de cita.");
  const appointment = await client.query<{ status: string; title: string }>(
    "SELECT status,title FROM public.appointments WHERE tenant_id=$1::uuid AND id=$2::uuid FOR UPDATE",
    [tenantId, event.entity.id],
  );
  const current = appointment.rows[0];
  if (!current) throw new Error("No encontramos la cita dentro del dealer del workflow.");
  const changed = current.status !== node.config.status;
  if (changed) {
    await client.query("SELECT set_config('app.automation_origin','system',true)");
    await client.query(
      "UPDATE public.appointments SET status=$3,updated_at=now() WHERE tenant_id=$1::uuid AND id=$2::uuid AND status IS DISTINCT FROM $3",
      [tenantId, event.entity.id, node.config.status],
    );
    const dealer = await client.query<{ dealer_name: string }>(
      "SELECT dealer_name FROM public.tenants WHERE dealer_id=$1::uuid",
      [tenantId],
    );
    await client.query(
      `INSERT INTO public.admin_audit_events
         (actor_user_id,actor_email,actor_name,target_tenant_id,dealer_name,category,action,outcome,summary,reference_id,entity_id)
       VALUES (NULL,'automation@system.local','Automatización HGS CRM',$1::uuid,$2,'appointments','appointment.status_updated_by_automation','success',$3,$4,$5)`,
      [
        tenantId,
        dealer.rows[0]?.dealer_name ?? null,
        `La automatización cambió la cita ${current.title} a ${node.config.status}.`,
        `automation:${runId}:${node.id}`,
        event.entity.id,
      ],
    );
  }
  return {
    nextNodeId: findAutomationNextNode(definition, node.id, "next"),
    finished: false,
    output: {
      appointmentId: event.entity.id,
      previousStatus: current.status,
      status: node.config.status,
      changed,
    },
  };
}

async function executeRoundRobinAssignmentNode(
  client: PoolClient,
  tenantId: string,
  workflowId: string,
  runId: string,
  event: AutomationEvent,
  definition: AutomationWorkflowDefinition,
  node: Extract<AutomationWorkflowNode, { type: "conversation.assign_round_robin" }>,
): Promise<{
  nextNodeId?: string;
  finished: false;
  waitSeconds?: undefined;
  output: Record<string, unknown>;
}> {
  if (event.type !== "message.received" || event.entity.type !== "message")
    throw new Error("La ronda requiere un mensaje entrante.");
  const state = await client.query<{ round_robin_state: Record<string, number> }>(
    "SELECT round_robin_state FROM public.automation_workflows WHERE tenant_id=$1::uuid AND id=$2::uuid FOR UPDATE",
    [tenantId, workflowId],
  );
  if (!state.rows[0]) throw new Error("No encontramos el workflow de asignación.");
  const message = await client.query<{ conversation_id: string }>(
    "SELECT conversation_id::text FROM public.messages WHERE tenant_id=$1::uuid AND id=$2::uuid AND conversation_id=$3::uuid AND direction='inbound' AND status='received'",
    [tenantId, event.entity.id, event.payload.conversationId],
  );
  if (!message.rows[0])
    throw new Error("El mensaje entrante ya no está disponible en este dealer.");
  const conversation = await client.query<{ assigned_user_id: string | null }>(
    "SELECT assigned_user_id::text FROM public.conversations WHERE tenant_id=$1::uuid AND id=$2::uuid FOR UPDATE",
    [tenantId, event.payload.conversationId],
  );
  if (!conversation.rows[0]) throw new Error("No encontramos la conversación del mensaje.");
  const currentIndex = state.rows[0].round_robin_state?.[node.id] ?? 0;
  const startIndex =
    Number.isSafeInteger(currentIndex) && currentIndex >= 0
      ? currentIndex % node.config.advisorIds.length
      : 0;
  const members = await client.query<{ user_id: string }>(
    `SELECT m.user_id::text FROM public.user_tenant_memberships m JOIN public.app_users u ON u.id=m.user_id
     WHERE m.tenant_id=$1::uuid AND m.user_id=ANY($2::uuid[]) AND m.role='advisor' AND u.account_type='user' AND u.status='active'`,
    [tenantId, node.config.advisorIds],
  );
  const activeIds = new Set(members.rows.map((member) => member.user_id));
  const index = Array.from(
    { length: node.config.advisorIds.length },
    (_, offset) => (startIndex + offset) % node.config.advisorIds.length,
  ).find((candidate) => activeIds.has(node.config.advisorIds[candidate]!));
  if (index === undefined) throw new Error("La ronda no tiene asesores activos en este dealer.");
  const assignedUserId = node.config.advisorIds[index]!;
  const changed = conversation.rows[0].assigned_user_id !== assignedUserId;
  if (changed) {
    await client.query("SELECT set_config('app.automation_origin','system',true)");
    await client.query(
      "UPDATE public.conversations SET assigned_user_id=$3::uuid WHERE tenant_id=$1::uuid AND id=$2::uuid AND assigned_user_id IS DISTINCT FROM $3::uuid",
      [tenantId, event.payload.conversationId, assignedUserId],
    );
    const dealer = await client.query<{ dealer_name: string }>(
      "SELECT dealer_name FROM public.tenants WHERE dealer_id=$1::uuid",
      [tenantId],
    );
    await client.query(
      `INSERT INTO public.admin_audit_events
       (actor_user_id,actor_email,actor_name,target_tenant_id,dealer_name,category,action,outcome,summary,reference_id,entity_id)
       VALUES (NULL,'automation@system.local','Automatización HGS CRM',$1::uuid,$2,'contacts','conversation.assigned_by_automation','success',$3,$4,$5)`,
      [
        tenantId,
        dealer.rows[0]?.dealer_name ?? null,
        "La automatización asignó la conversación en ronda.",
        `automation:${runId}:${node.id}`,
        event.payload.conversationId,
      ],
    );
  }
  await client.query(
    "UPDATE public.automation_workflows SET round_robin_state=jsonb_set(round_robin_state,ARRAY[$3::text],to_jsonb($4::int),true) WHERE tenant_id=$1::uuid AND id=$2::uuid",
    [tenantId, workflowId, node.id, (index + 1) % node.config.advisorIds.length],
  );
  return {
    nextNodeId: findAutomationNextNode(definition, node.id, "next"),
    finished: false,
    output: { conversationId: event.payload.conversationId, assignedUserId, index, changed },
  };
}

async function executeConversationAssignmentNode(
  client: PoolClient,
  tenantId: string,
  runId: string,
  event: AutomationEvent,
  definition: AutomationWorkflowDefinition,
  node: Extract<AutomationWorkflowNode, { type: "conversation.assign" }>,
): Promise<{
  nextNodeId?: string;
  finished: false;
  waitSeconds?: undefined;
  output: Record<string, unknown>;
}> {
  if (event.entity.type !== "conversation")
    throw new Error("El nodo requiere un evento de conversación.");
  const conversation = await client.query<{ assignedUserId: string | null }>(
    'SELECT assigned_user_id::text AS "assignedUserId" FROM public.conversations WHERE tenant_id=$1::uuid AND id=$2::uuid FOR UPDATE',
    [tenantId, event.entity.id],
  );
  const current = conversation.rows[0];
  if (!current) throw new Error("No encontramos la conversación dentro del dealer del workflow.");
  if (node.config.assignedUserId) {
    const member = await client.query(
      `SELECT 1 FROM public.user_tenant_memberships AS m JOIN public.app_users AS u ON u.id=m.user_id
        WHERE m.tenant_id=$1::uuid AND m.user_id=$2::uuid AND u.account_type='user' AND u.status='active'`,
      [tenantId, node.config.assignedUserId],
    );
    if (member.rowCount !== 1)
      throw new Error("El asesor asignado no pertenece al dealer o está inactivo.");
  }
  const changed = current.assignedUserId !== node.config.assignedUserId;
  if (changed) {
    await client.query("SELECT set_config('app.automation_origin','system',true)");
    await client.query(
      "UPDATE public.conversations SET assigned_user_id=$3::uuid WHERE tenant_id=$1::uuid AND id=$2::uuid AND assigned_user_id IS DISTINCT FROM $3::uuid",
      [tenantId, event.entity.id, node.config.assignedUserId],
    );
    const dealer = await client.query<{ dealer_name: string }>(
      "SELECT dealer_name FROM public.tenants WHERE dealer_id=$1::uuid",
      [tenantId],
    );
    await client.query(
      `INSERT INTO public.admin_audit_events
         (actor_user_id,actor_email,actor_name,target_tenant_id,dealer_name,category,action,outcome,summary,reference_id,entity_id)
       VALUES (NULL,'automation@system.local','Automatización HGS CRM',$1::uuid,$2,'contacts','conversation.assigned_by_automation','success',$3,$4,$5)`,
      [
        tenantId,
        dealer.rows[0]?.dealer_name ?? null,
        node.config.assignedUserId
          ? "La automatización asignó la conversación a un asesor."
          : "La automatización quitó la asignación de la conversación.",
        `automation:${runId}:${node.id}`,
        event.entity.id,
      ],
    );
  }
  return {
    nextNodeId: findAutomationNextNode(definition, node.id, "next"),
    finished: false,
    output: {
      conversationId: event.entity.id,
      assignedUserId: node.config.assignedUserId,
      changed,
    },
  };
}

async function executeConversationReadStatusNode(
  client: PoolClient,
  tenantId: string,
  runId: string,
  event: AutomationEvent,
  definition: AutomationWorkflowDefinition,
  node: Extract<AutomationWorkflowNode, { type: "conversation.update_read_status" }>,
): Promise<{
  nextNodeId?: string;
  finished: false;
  waitSeconds?: undefined;
  output: Record<string, unknown>;
}> {
  if (event.entity.type !== "conversation")
    throw new Error("El nodo requiere un evento de conversación.");
  const conversation = await client.query<{ is_read: boolean }>(
    "SELECT read_at IS NOT NULL AS is_read FROM public.conversations WHERE tenant_id=$1::uuid AND id=$2::uuid FOR UPDATE",
    [tenantId, event.entity.id],
  );
  const current = conversation.rows[0];
  if (!current) throw new Error("No encontramos la conversación dentro del dealer del workflow.");
  const changed = current.is_read !== node.config.isRead;
  if (changed) {
    await client.query("SELECT set_config('app.automation_origin','system',true)");
    await client.query(
      "UPDATE public.conversations SET read_at=CASE WHEN $3::boolean THEN COALESCE(read_at,now()) ELSE NULL END WHERE tenant_id=$1::uuid AND id=$2::uuid AND (read_at IS NOT NULL) IS DISTINCT FROM $3::boolean",
      [tenantId, event.entity.id, node.config.isRead],
    );
    const dealer = await client.query<{ dealer_name: string }>(
      "SELECT dealer_name FROM public.tenants WHERE dealer_id=$1::uuid",
      [tenantId],
    );
    await client.query(
      "INSERT INTO public.admin_audit_events (actor_user_id,actor_email,actor_name,target_tenant_id,dealer_name,category,action,outcome,summary,reference_id,entity_id) VALUES (NULL,'automation@system.local','Automatización HGS CRM',$1::uuid,$2,'contacts','conversation.read_status_updated_by_automation','success',$3,$4,$5)",
      [
        tenantId,
        dealer.rows[0]?.dealer_name ?? null,
        node.config.isRead
          ? "La automatización marcó la conversación como leída."
          : "La automatización marcó la conversación como no leída.",
        "automation:" + runId + ":" + node.id,
        event.entity.id,
      ],
    );
  }
  return {
    nextNodeId: findAutomationNextNode(definition, node.id, "next"),
    finished: false,
    output: {
      conversationId: event.entity.id,
      previousIsRead: current.is_read,
      isRead: node.config.isRead,
      changed,
    },
  };
}

async function executeCreateTaskNode(
  client: PoolClient,
  tenantId: string,
  runId: string,
  event: AutomationEvent,
  definition: AutomationWorkflowDefinition,
  node: Extract<AutomationWorkflowNode, { type: "task.create" }>,
): Promise<{
  nextNodeId?: string;
  finished: false;
  waitSeconds?: undefined;
  output: Record<string, unknown>;
}> {
  let entityType = event.entity.type;
  let sourceEntityId = event.entity.id;
  if (
    event.entity.type === "message" &&
    (event.type === "message.received" || event.type === "message.sent")
  ) {
    const linked = (
      await client.query<{ id: string }>(
        "SELECT cv.id::text AS id FROM public.messages m JOIN public.conversations cv ON cv.tenant_id=m.tenant_id AND cv.id=m.conversation_id WHERE m.tenant_id=$1 AND m.id=$2 AND cv.id=$3 AND cv.contact_id=$4",
        [tenantId, event.entity.id, event.payload.conversationId, event.payload.contactId],
      )
    ).rows[0];
    if (!linked)
      throw new Error("El mensaje no pertenece a la conversación y contacto del evento.");
    entityType = "conversation";
    sourceEntityId = linked.id;
  }
  if (!["contact", "conversation", "opportunity", "appointment"].includes(entityType))
    throw new Error("El evento no tiene una entidad compatible para crear una tarea.");
  if (node.config.assignedUserId) {
    const member = await client.query(
      "SELECT 1 FROM public.user_tenant_memberships m JOIN public.app_users u ON u.id=m.user_id WHERE m.tenant_id=$1::uuid AND m.user_id=$2::uuid AND u.account_type='user' AND u.status='active'",
      [tenantId, node.config.assignedUserId],
    );
    if (!member.rowCount)
      throw new Error("El responsable debe ser un usuario activo del dealer del workflow.");
  }
  let contactId: string | null = null;
  if (entityType === "contact") {
    const contact = await client.query(
      "SELECT id FROM public.contacts WHERE tenant_id=$1::uuid AND id=$2::uuid",
      [tenantId, sourceEntityId],
    );
    if (!contact.rowCount)
      throw new Error("No encontramos el contacto dentro del dealer del workflow.");
    contactId = sourceEntityId;
  } else {
    const relation =
      entityType === "conversation"
        ? "public.conversations"
        : entityType === "opportunity"
          ? "public.opportunities"
          : "public.appointments";
    const linked = await client.query<{ contact_id: string | null }>(
      "SELECT contact_id::text AS contact_id FROM " +
        relation +
        " WHERE tenant_id=$1::uuid AND id=$2::uuid FOR UPDATE",
      [tenantId, sourceEntityId],
    );
    if (!linked.rows[0])
      throw new Error("No encontramos el registro del evento dentro del dealer del workflow.");
    contactId = linked.rows[0].contact_id;
  }
  const referenceId = "automation:" + runId + ":" + node.id;
  const inserted = await client.query<{ id: string; due_at: Date | string }>(
    `INSERT INTO public.crm_tasks (tenant_id,contact_id,source_entity_type,source_entity_id,title,description,assigned_user_id,due_at,automation_reference_id)
     VALUES ($1::uuid,$2::uuid,$3,$4::uuid,$5,$6,$7::uuid,now()+make_interval(hours=>$8::integer),$9)
     ON CONFLICT (tenant_id,automation_reference_id) WHERE automation_reference_id IS NOT NULL DO NOTHING
     RETURNING id::text AS id,due_at`,
    [
      tenantId,
      contactId,
      entityType,
      sourceEntityId,
      node.config.title.trim(),
      node.config.description?.trim() || null,
      node.config.assignedUserId,
      node.config.dueInHours,
      referenceId,
    ],
  );
  const created = inserted.rows[0];
  const task =
    created ??
    (
      await client.query<{ id: string; due_at: Date | string }>(
        "SELECT id::text AS id,due_at FROM public.crm_tasks WHERE tenant_id=$1::uuid AND automation_reference_id=$2",
        [tenantId, referenceId],
      )
    ).rows[0];
  if (!task) throw new Error("No pudimos recuperar la tarea creada por esta ejecución.");
  if (created) {
    const dealer = await client.query<{ dealer_name: string }>(
      "SELECT dealer_name FROM public.tenants WHERE dealer_id=$1::uuid",
      [tenantId],
    );
    await client.query(
      "INSERT INTO public.admin_audit_events (actor_user_id,actor_email,actor_name,target_tenant_id,dealer_name,category,action,outcome,summary,reference_id,entity_id) VALUES (NULL,'automation@system.local','Automatización HGS CRM',$1::uuid,$2,'tasks','task.created_by_automation','success',$3,$4,$5)",
      [
        tenantId,
        dealer.rows[0]?.dealer_name ?? null,
        "La automatización creó la tarea " + node.config.title.trim() + ".",
        referenceId,
        task.id,
      ],
    );
  }
  return {
    nextNodeId: findAutomationNextNode(definition, node.id, "next"),
    finished: false,
    output: {
      taskId: task.id,
      contactId,
      sourceEntityType: entityType,
      sourceEntityId: sourceEntityId,
      dueAt: new Date(task.due_at).toISOString(),
      created: Boolean(created),
    },
  };
}

async function executeOpportunityAssignmentNode(
  client: PoolClient,
  tenantId: string,
  runId: string,
  event: AutomationEvent,
  definition: AutomationWorkflowDefinition,
  node: Extract<AutomationWorkflowNode, { type: "opportunity.assign" }>,
): Promise<{
  nextNodeId?: string;
  finished: false;
  waitSeconds?: undefined;
  output: Record<string, unknown>;
}> {
  if (event.entity.type !== "opportunity")
    throw new Error("El nodo requiere un evento de oportunidad.");
  const opportunity = await client.query<{ assignedUserId: string | null; title: string }>(
    'SELECT assigned_user_id::text AS "assignedUserId",title FROM public.opportunities WHERE tenant_id=$1::uuid AND id=$2::uuid FOR UPDATE',
    [tenantId, event.entity.id],
  );
  const current = opportunity.rows[0];
  if (!current) throw new Error("No encontramos la oportunidad dentro del dealer del workflow.");
  if (node.config.assignedUserId) {
    const member = await client.query(
      `SELECT 1 FROM public.user_tenant_memberships AS m JOIN public.app_users AS u ON u.id=m.user_id
        WHERE m.tenant_id=$1::uuid AND m.user_id=$2::uuid AND u.account_type='user' AND u.status='active'`,
      [tenantId, node.config.assignedUserId],
    );
    if (member.rowCount !== 1)
      throw new Error("El asesor asignado no pertenece al dealer o está inactivo.");
  }
  const changed = current.assignedUserId !== node.config.assignedUserId;
  if (changed) {
    await client.query("SELECT set_config('app.automation_origin','system',true)");
    await client.query(
      "UPDATE public.opportunities SET assigned_user_id=$3::uuid,updated_at=now() WHERE tenant_id=$1::uuid AND id=$2::uuid AND assigned_user_id IS DISTINCT FROM $3::uuid",
      [tenantId, event.entity.id, node.config.assignedUserId],
    );
    const dealer = await client.query<{ dealer_name: string }>(
      "SELECT dealer_name FROM public.tenants WHERE dealer_id=$1::uuid",
      [tenantId],
    );
    await client.query(
      `INSERT INTO public.admin_audit_events
         (actor_user_id,actor_email,actor_name,target_tenant_id,dealer_name,category,action,outcome,summary,reference_id,entity_id)
       VALUES (NULL,'automation@system.local','Automatización HGS CRM',$1::uuid,$2,'opportunities','opportunity.assigned_by_automation','success',$3,$4,$5)`,
      [
        tenantId,
        dealer.rows[0]?.dealer_name ?? null,
        node.config.assignedUserId
          ? `La automatización asignó la oportunidad ${current.title} a un asesor.`
          : `La automatización quitó la asignación de la oportunidad ${current.title}.`,
        `automation:${runId}:${node.id}`,
        event.entity.id,
      ],
    );
  }
  return {
    nextNodeId: findAutomationNextNode(definition, node.id, "next"),
    finished: false,
    output: { opportunityId: event.entity.id, assignedUserId: node.config.assignedUserId, changed },
  };
}

function safeError(error: unknown): string {
  return safeErrorLabel(error);
}

async function executeMessageDeliveryNode(
  client: PoolClient,
  tenantId: string,
  runId: string,
  event: AutomationEvent,
  definition: AutomationWorkflowDefinition,
  node: Extract<AutomationWorkflowNode, { type: "message.send" }>,
  enabled: boolean,
): Promise<{
  nextNodeId?: string;
  finished: false;
  waitSeconds?: undefined;
  output: Record<string, unknown>;
}> {
  if (!enabled)
    return {
      nextNodeId: findAutomationNextNode(definition, node.id, "next"),
      finished: false,
      output: { status: "suppressed", reason: "provider_delivery_disabled" },
    };
  if (event.type !== "message.received" || event.entity.type !== "message")
    throw new Error("El envío requiere un mensaje entrante reciente como trigger.");
  const conversationId = event.payload.conversationId;
  const incoming = await client.query<{
    contact_id: string;
    channel: string;
    consent_state: string;
    created_at: Date;
    content: string;
  }>(
    `SELECT c.contact_id::text AS contact_id,c.channel,ct.consent_state,m.created_at,m.content
       FROM public.conversations c JOIN public.contacts ct ON ct.tenant_id=c.tenant_id AND ct.id=c.contact_id
       JOIN public.messages m ON m.tenant_id=c.tenant_id AND m.conversation_id=c.id AND m.id=$4::uuid AND m.direction='inbound'
      WHERE c.tenant_id=$1::uuid AND c.id=$2::uuid AND ct.id=$3::uuid AND c.state='open'`,
    [tenantId, conversationId, event.payload.contactId, event.entity.id],
  );
  const current = incoming.rows[0];
  if (!current)
    throw new Error(
      "No encontramos una conversación abierta y el mensaje de origen dentro del dealer.",
    );
  const channel = current.channel.trim().toLocaleLowerCase("en-US");
  if (!["messenger", "instagram", "whatsapp"].includes(channel))
    return {
      nextNodeId: findAutomationNextNode(definition, node.id, "next"),
      finished: false,
      output: { status: "suppressed", reason: "unsupported_channel", channel },
    };
  const recentInbound = await client.query<{ created_at: Date; content: string; newer: boolean }>(
    `SELECT created_at,content,EXISTS (
       SELECT 1 FROM public.messages later WHERE later.tenant_id=$1::uuid AND later.conversation_id=$2::uuid
         AND later.direction='inbound' AND later.id<>$3::uuid AND later.created_at>=m.created_at
     ) AS newer
       FROM public.messages m WHERE m.tenant_id=$1::uuid AND m.conversation_id=$2::uuid AND m.id=$3::uuid AND m.direction='inbound'`,
    [tenantId, conversationId, event.entity.id],
  );
  const latest = recentInbound.rows[0];
  if (!latest)
    throw new Error("No encontramos un mensaje entrante reciente para esta conversación.");
  const optOut = /^(?:STOP|SALIR|CANCELAR|BAJA|PARAR|UNSUBSCRIBE|QUIT|END)[.!\s]*$/i.test(
    latest.content.trim(),
  );
  if (optOut) {
    await client.query(
      "UPDATE public.contacts SET consent_state='denied' WHERE tenant_id=$1::uuid AND id=$2::uuid AND consent_state IS DISTINCT FROM 'denied'",
      [tenantId, event.payload.contactId],
    );
    return {
      nextNodeId: findAutomationNextNode(definition, node.id, "next"),
      finished: false,
      output: { status: "suppressed", reason: "opt_out", channel },
    };
  }
  if (latest.newer)
    return {
      nextNodeId: findAutomationNextNode(definition, node.id, "next"),
      finished: false,
      output: { status: "suppressed", reason: "client_replied_after_trigger", channel },
    };
  if (current.consent_state !== "granted")
    return {
      nextNodeId: findAutomationNextNode(definition, node.id, "next"),
      finished: false,
      output: { status: "suppressed", reason: "consent_not_granted", channel },
    };
  if (Date.now() - new Date(latest.created_at).getTime() > 24 * 60 * 60 * 1000)
    return {
      nextNodeId: findAutomationNextNode(definition, node.id, "next"),
      finished: false,
      output: { status: "suppressed", reason: "messaging_window_expired", channel },
    };
  const reference = `automation:${runId}:${node.id}`;
  const inserted = await client.query<{ id: string; status: string }>(
    `INSERT INTO public.automation_message_deliveries (tenant_id,run_id,node_id,conversation_id,contact_id,source_message_id,channel,body,reference_key)
     VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::uuid,$7,$8,$9)
     ON CONFLICT (tenant_id,reference_key) DO NOTHING RETURNING id::text AS id,status`,
    [
      tenantId,
      runId,
      node.id,
      conversationId,
      event.payload.contactId,
      event.entity.id,
      channel,
      node.config.body.trim(),
      reference,
    ],
  );
  const delivery =
    inserted.rows[0] ??
    (
      await client.query<{ id: string; status: string }>(
        "SELECT id::text AS id,status FROM public.automation_message_deliveries WHERE tenant_id=$1::uuid AND reference_key=$2",
        [tenantId, reference],
      )
    ).rows[0];
  if (!delivery) throw new Error("No pudimos registrar la entrega pendiente.");
  return {
    nextNodeId: findAutomationNextNode(definition, node.id, "next"),
    finished: false,
    output: {
      status: delivery.status,
      deliveryId: delivery.id,
      channel,
      created: Boolean(inserted.rows[0]),
    },
  };
}

async function executeCreateNotificationNode(
  client: PoolClient,
  tenantId: string,
  runId: string,
  definition: AutomationWorkflowDefinition,
  node: Extract<AutomationWorkflowNode, { type: "notification.create" }>,
): Promise<{
  nextNodeId?: string;
  finished: false;
  waitSeconds?: undefined;
  output: Record<string, unknown>;
}> {
  const recipient = await client.query(
    `SELECT 1 FROM public.user_tenant_memberships m
       JOIN public.app_users u ON u.id=m.user_id
      WHERE m.tenant_id=$1::uuid AND m.user_id=$2::uuid AND u.account_type='user' AND u.status='active'`,
    [tenantId, node.config.recipientUserId],
  );
  if (!recipient.rowCount)
    throw new Error("El destinatario debe ser un usuario activo del dealer del workflow.");
  const referenceId = `automation:${runId}:${node.id}`;
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO public.crm_notifications (tenant_id,recipient_user_id,title,body,automation_reference_id)
     VALUES ($1::uuid,$2::uuid,$3,$4,$5)
     ON CONFLICT (tenant_id,automation_reference_id) DO NOTHING
     RETURNING id::text AS id`,
    [
      tenantId,
      node.config.recipientUserId,
      node.config.title.trim(),
      node.config.body.trim(),
      referenceId,
    ],
  );
  const notification =
    inserted.rows[0] ??
    (
      await client.query<{ id: string }>(
        "SELECT id::text AS id FROM public.crm_notifications WHERE tenant_id=$1::uuid AND automation_reference_id=$2",
        [tenantId, referenceId],
      )
    ).rows[0];
  if (!notification) throw new Error("No pudimos recuperar el aviso interno de esta ejecución.");
  return {
    nextNodeId: findAutomationNextNode(definition, node.id, "next"),
    finished: false,
    output: {
      notificationId: notification.id,
      recipientUserId: node.config.recipientUserId,
      created: Boolean(inserted.rows[0]),
    },
  };
}
