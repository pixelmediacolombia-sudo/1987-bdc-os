import {
  SofiaAssistanceRepository,
  sameAssistanceContext,
} from "@/modules/conversation-agents/infrastructure/persistence/postgres/sofia-assistance.repository";
import { revalidateInventoryOffer } from "@/features/inventory/application/inventory-availability.service";
import express, { type Request, type Response } from "express";
import {
  listAvailableInventory,
  type AvailableInventoryUnit,
} from "@/features/inventory/application/inventory-availability.service";
import type { Pool } from "pg";
import {
  dealerUser,
  isMember,
  UUID,
  withTenant,
} from "@/features/contacts/presentation/http/contacts.route-helpers";
import {
  isTenantAdvisor,
  isTenantManager,
} from "@/features/identity/application/tenant-membership.service";
import type { PolicyPackProviderPort } from "@/modules/memory/application/ports/policy-pack.provider.port";
import {
  sofiaPolicyFromPolicyPack,
  type SofiaLeadLevel,
  type SofiaPolicy,
} from "@/modules/decisions/domain/sofia-conversation";

export type ConversationAgentDraftInput = {
  instructions: string;
  knowledgeBase: string;
  dealerName: string;
  sofiaPolicy: SofiaPolicy;
  sofiaLeadLevel?: SofiaLeadLevel;
  preferredLanguage?: string;
  transcript: Array<{ direction: string; senderType: string; content: string; createdAt: string }>;
  activeFacts: Record<string, string>;
  objectives: Array<{ objectiveType: string; asked: boolean; answered: boolean; skipped: boolean }>;
  inventoryProposal?: {
    requested: string;
    alternatives: string[];
    budgetUsd: number;
    condition?: "new" | "used";
    candidates: Array<{
      vin: string;
      year: number;
      make: string;
      model: string;
      trim: string | null;
      priceCents: number;
      condition: string;
    }>;
  };
};
export type DraftGenerator = (model: string, input: ConversationAgentDraftInput) => Promise<string>;
type AgentRow = {
  id: string;
  name: string;
  instructions: string;
  model: string;
  knowledgeBase: string;
  enabled: boolean;
  createdAt: Date | string;
  updatedAt: Date | string;
};
type AgentInput = {
  dealerId: string;
  name: string;
  instructions: string;
  model: string;
  knowledgeBase: string;
  enabled: boolean;
  userId: string;
};
const FIELDS = `id::text AS id,name,instructions,model,knowledge_base AS "knowledgeBase",enabled,created_at AS "createdAt",updated_at AS "updatedAt"`;
const MAX_INSTRUCTIONS = 3000;
const MAX_KNOWLEDGE = 6000;
const agentDraftAttempts = new Map<string, number[]>();

export class ConversationAgentsController {
  constructor(
    private readonly pool: Pool,
    private readonly enabled: boolean,
    private readonly allowedModels: string[],
    private readonly draftGenerator?: DraftGenerator,
    private readonly policyPackProvider?: PolicyPackProviderPort,
  ) {}

  async getModels(request: Request, response: Response): Promise<void> {
    const access = await this.authorize(request, response, this.queryDealerId(request));
    if (!access) return;
    if (access.role !== "manager") {
      response.status(403).json({ error: "Solo el gestor puede configurar asistentes." });
      return;
    }
    if (!this.enabled) {
      response.status(404).json({ error: "Esta función todavía no está habilitada." });
      return;
    }
    response.json({ models: this.allowedModels, providerConfigured: Boolean(this.draftGenerator) });
  }

  async listAgents(request: Request, response: Response): Promise<void> {
    try {
      const dealerId = this.queryDealerId(request);
      const access = await this.authorize(request, response, dealerId);
      if (!access) return;
      if (!this.enabled) {
        response.status(404).json({ error: "Esta función todavía no está habilitada." });
        return;
      }
      const agents = await withTenant(
        this.pool,
        dealerId,
        async (client) =>
          (
            await client.query<AgentRow>(
              access.role === "manager"
                ? `SELECT ${FIELDS} FROM public.conversation_agents WHERE tenant_id=$1::uuid ORDER BY lower(name),id`
                : `SELECT id::text AS id,name,''::text AS instructions,model,''::text AS "knowledgeBase",
                    enabled,created_at AS "createdAt",updated_at AS "updatedAt"
               FROM public.conversation_agents WHERE tenant_id=$1::uuid AND enabled=true ORDER BY lower(name),id`,
              [dealerId],
            )
          ).rows,
      );
      response.json({ agents });
    } catch {
      if (!response.headersSent)
        response.status(500).json({ error: "No pudimos cargar los asistentes." });
    }
  }

  async createAgent(request: Request, response: Response): Promise<void> {
    try {
      const access = parseAgentInput(request.body);
      if (!access) {
        response.status(400).json({ error: "Revisa los datos del asistente." });
        return;
      }
      const principal = await this.authorize(request, response, access.dealerId);
      if (!principal) return;
      if (principal.role !== "manager") {
        response.status(403).json({ error: "Solo el gestor puede configurar asistentes." });
        return;
      }
      access.userId = principal.userId;
      if (!this.enabled) {
        response.status(404).json({ error: "Esta función todavía no está habilitada." });
        return;
      }
      if (!this.allowedModels.includes(access.model)) {
        response.status(422).json({ error: "Selecciona un modelo permitido." });
        return;
      }
      const agent = await withTenant(
        this.pool,
        access.dealerId,
        async (client) =>
          (
            await client.query<AgentRow>(
              `INSERT INTO public.conversation_agents (tenant_id,name,instructions,model,knowledge_base,enabled,created_by_user_id,updated_by_user_id)
         VALUES ($1::uuid,$2,$3,$4,$5,false,$6::uuid,$6::uuid) RETURNING ${FIELDS}`,
              [
                access.dealerId,
                access.name,
                access.instructions,
                access.model,
                access.knowledgeBase,
                access.userId,
              ],
            )
          ).rows[0],
      );
      response.status(201).json({ agent });
    } catch (error) {
      if (!response.headersSent && isUniqueViolation(error)) {
        response
          .status(409)
          .json({ error: "Ya existe un asistente con ese nombre en este dealer." });
        return;
      }
      if (!response.headersSent)
        response.status(500).json({ error: "No pudimos crear el asistente." });
    }
  }

  async updateAgent(request: Request, response: Response): Promise<void> {
    try {
      const access = parseAgentInput(request.body);
      const agentId = typeof request.params.agentId === "string" ? request.params.agentId : "";
      if (!access || !UUID.test(agentId)) {
        response.status(400).json({ error: "Revisa los datos del asistente." });
        return;
      }
      const principal = await this.authorize(request, response, access.dealerId);
      if (!principal) return;
      if (principal.role !== "manager") {
        response.status(403).json({ error: "Solo el gestor puede configurar asistentes." });
        return;
      }
      access.userId = principal.userId;
      if (!this.enabled) {
        response.status(404).json({ error: "Esta función todavía no está habilitada." });
        return;
      }
      if (!this.allowedModels.includes(access.model)) {
        response.status(422).json({ error: "Selecciona un modelo permitido." });
        return;
      }
      const agent = await withTenant(
        this.pool,
        access.dealerId,
        async (client) =>
          (
            await client.query<AgentRow>(
              `UPDATE public.conversation_agents SET name=$3,instructions=$4,model=$5,knowledge_base=$6,enabled=$7,updated_by_user_id=$8::uuid,updated_at=now()
          WHERE tenant_id=$1::uuid AND id=$2::uuid RETURNING ${FIELDS}`,
              [
                access.dealerId,
                agentId,
                access.name,
                access.instructions,
                access.model,
                access.knowledgeBase,
                access.enabled,
                access.userId,
              ],
            )
          ).rows[0],
      );
      if (!agent) {
        response.status(404).json({ error: "No encontramos ese asistente." });
        return;
      }
      response.json({ agent });
    } catch (error) {
      if (!response.headersSent && isUniqueViolation(error)) {
        response
          .status(409)
          .json({ error: "Ya existe un asistente con ese nombre en este dealer." });
        return;
      }
      if (!response.headersSent)
        response.status(500).json({ error: "No pudimos guardar el asistente." });
    }
  }

  async generateDraft(request: Request, response: Response): Promise<void> {
    try {
      const body = record(request.body);
      const dealerId = typeof body?.dealerId === "string" ? body.dealerId : "";
      const conversationId = typeof body?.conversationId === "string" ? body.conversationId : "";
      if (body?.confirmExternalProcessing !== true) {
        response
          .status(400)
          .json({ error: "Confirma el envío del contexto a OpenAI para continuar." });
        return;
      }
      const criteria =
        body?.inventoryProposal === undefined
          ? undefined
          : parseInventoryProposalCriteria(body.inventoryProposal);
      if (body?.inventoryProposal !== undefined && !criteria) {
        response.status(400).json({ error: "Revisa los criterios de la propuesta." });
        return;
      }
      const access = await this.authorize(request, response, dealerId);
      if (!access) return;
      if (!this.enabled) {
        response.status(404).json({ error: "Esta función todavía no está habilitada." });
        return;
      }
      const agentId = typeof request.params.agentId === "string" ? request.params.agentId : "";
      if (!UUID.test(agentId) || !UUID.test(conversationId)) {
        response.status(400).json({ error: "El asistente o la conversación no son válidos." });
        return;
      }
      if (!this.draftGenerator) {
        response.status(503).json({ error: "La conexión con OpenAI no está configurada." });
        return;
      }
      const assistance = new SofiaAssistanceRepository(this.pool);
      const guard = await assistance.load(
        dealerId,
        conversationId,
        access.role === "advisor" ? access.userId : null,
      );
      if (!guard) {
        response.status(404).json({ error: "No encontramos esa conversación." });
        return;
      }
      if (guard.blockReason) {
        response.status(409).json({
          error: "SofIA está detenida por baja, atención humana o conversación cerrada.",
          reasonCode: guard.blockReason,
        });
        return;
      }
      const context = await withTenant(this.pool, dealerId, async (client) => {
        const agent = (
          await client.query<{
            instructions: string;
            knowledgeBase: string;
            model: string;
            enabled: boolean;
          }>(
            `SELECT instructions,knowledge_base AS "knowledgeBase",model,enabled FROM public.conversation_agents WHERE tenant_id=$1::uuid AND id=$2::uuid`,
            [dealerId, agentId],
          )
        ).rows[0];
        if (!agent) return { kind: "agentMissing" as const };
        if (!agent.enabled) return { kind: "agentDisabled" as const };
        if (!this.allowedModels.includes(agent.model)) return { kind: "modelInvalid" as const };
        const conversation = (
          await client.query<{ contactId: string }>(
            `SELECT contact_id::text AS "contactId" FROM public.conversations
            WHERE tenant_id=$1::uuid AND id=$2::uuid AND state='open'
              AND ($3::uuid IS NULL OR assigned_user_id=$3::uuid)`,
            [dealerId, conversationId, access.role === "advisor" ? access.userId : null],
          )
        ).rows[0];
        if (!conversation) return { kind: "conversationMissing" as const };
        const tenant = (
          await client.query<{ dealerName: string | null; policyVersion: string }>(
            `SELECT dealer_name AS "dealerName",policy_version AS "policyVersion" FROM public.tenants WHERE dealer_id=$1::uuid`,
            [dealerId],
          )
        ).rows[0];
        if (!tenant) return { kind: "tenantMissing" as const };
        const sofiaState = (
          await client.query<{ leadLevel: SofiaLeadLevel }>(
            `SELECT lead_level AS "leadLevel" FROM public.sofia_conversation_state WHERE tenant_id=$1::uuid AND contact_id=$2::uuid LIMIT 1`,
            [dealerId, conversation.contactId],
          )
        ).rows[0];
        const transcript = (
          await client.query<{
            direction: string;
            senderType: string;
            content: string;
            createdAt: Date | string;
          }>(
            `SELECT direction,sender_type AS "senderType",left(content,2000) AS content,created_at AS "createdAt" FROM public.messages WHERE tenant_id=$1::uuid AND conversation_id=$2::uuid ORDER BY created_at DESC,id DESC LIMIT 12`,
            [dealerId, conversationId],
          )
        ).rows.reverse();
        const preferredLanguage =
          (
            await client.query<{ preferredLanguage: string | null }>(
              `SELECT preferred_language AS "preferredLanguage" FROM public.contacts WHERE tenant_id=$1::uuid AND id=$2::uuid`,
              [dealerId, conversation.contactId],
            )
          ).rows[0]?.preferredLanguage ?? undefined;
        const facts = (
          await client.query<{ key: string; value: string }>(
            `SELECT DISTINCT ON (key) key,value FROM public.facts WHERE tenant_id=$1::uuid AND contact_id=$2::uuid AND active=true ORDER BY key,observed_at DESC`,
            [dealerId, conversation.contactId],
          )
        ).rows;
        const objectives = (
          await client.query<{
            objectiveType: string;
            asked: boolean;
            answered: boolean;
            skipped: boolean;
          }>(
            `SELECT objective_type AS "objectiveType",asked,answered,skipped FROM public.objectives WHERE tenant_id=$1::uuid AND contact_id=$2::uuid ORDER BY objective_type`,
            [dealerId, conversation.contactId],
          )
        ).rows;
        return {
          kind: "ready" as const,
          agentSnapshot: agent,
          model: agent.model,
          policyVersion: tenant.policyVersion,
          dealerName: tenant.dealerName ?? "",
          sofiaLeadLevel: sofiaState?.leadLevel,
          input: {
            instructions: agent.instructions,
            knowledgeBase: agent.knowledgeBase,
            dealerName: tenant.dealerName ?? "",
            sofiaLeadLevel: sofiaState?.leadLevel,
            preferredLanguage,
            transcript: transcript.map((message) => ({
              ...message,
              createdAt: new Date(message.createdAt).toISOString(),
            })),
            activeFacts: Object.fromEntries(facts.map((fact) => [fact.key, fact.value])),
            objectives,
          },
        };
      });
      if (context.kind === "agentMissing") {
        response.status(404).json({ error: "No encontramos ese asistente." });
        return;
      }
      if (context.kind === "agentDisabled") {
        response.status(409).json({ error: "Activa el asistente antes de generar un borrador." });
        return;
      }
      if (context.kind === "modelInvalid") {
        response.status(422).json({ error: "El modelo guardado ya no está permitido." });
        return;
      }
      if (context.kind === "conversationMissing") {
        response
          .status(404)
          .json({ error: "No encontramos una conversación abierta en este dealer." });
        return;
      }
      if (context.kind === "tenantMissing") {
        response.status(404).json({ error: "No encontramos la configuración de este dealer." });
        return;
      }
      if (!this.policyPackProvider) {
        response
          .status(503)
          .json({ error: "La configuración de Sofia no está disponible para este dealer." });
        return;
      }
      if (!reserveDraftAttempt(`${dealerId}:${access.userId}`)) {
        response.status(429).json({
          error: "Alcanzaste el límite local de borradores. Espera un minuto e inténtalo de nuevo.",
        });
        return;
      }
      const policyPack = await this.policyPackProvider.load(context.policyVersion, dealerId);
      const sofiaPolicy = sofiaPolicyFromPolicyPack(policyPack);
      const agentStillCurrent = () =>
        withTenant(this.pool, dealerId, async (client) => {
          const current = (
            await client.query(
              `SELECT instructions,knowledge_base AS "knowledgeBase",model,enabled FROM public.conversation_agents WHERE tenant_id=$1::uuid AND id=$2::uuid`,
              [dealerId, agentId],
            )
          ).rows[0];
          return Boolean(
            current?.enabled && JSON.stringify(current) === JSON.stringify(context.agentSnapshot),
          );
        });
      if (criteria) {
        const candidates = filterInventoryProposalCandidates(
          await listAvailableInventory(this.pool, dealerId),
          criteria,
        );
        if (!candidates.length) {
          response.json({ options: [], model: context.model });
          return;
        }
        const selection = await this.draftGenerator(context.model, {
          ...context.input,
          sofiaPolicy,
          inventoryProposal: {
            ...criteria,
            candidates: candidates.map(({ unit }) => ({
              vin: unit.vin,
              year: unit.year,
              make: unit.make,
              model: unit.model,
              trim: unit.trim,
              priceCents: unit.priceCents,
              condition: unit.condition,
            })),
          },
        });
        const selected = parseInventoryProposalSelection(selection, candidates);
        if (!selected) {
          response
            .status(502)
            .json({ error: "SofIA no devolvió una selección válida. Inténtalo de nuevo." });
          return;
        }
        const latest = await assistance.load(
          dealerId,
          conversationId,
          access.role === "advisor" ? access.userId : null,
        );
        const valid =
          selected &&
          (await Promise.all(
            selected.map((option) =>
              revalidateInventoryOffer(this.pool, dealerId, option.unit.proof),
            ),
          ));
        if (
          !latest ||
          latest.blockReason ||
          !sameAssistanceContext(guard, latest) ||
          !(await agentStillCurrent()) ||
          !valid ||
          valid.some((check) => !check.valid)
        ) {
          response.status(409).json({
            error:
              "El contexto o el inventario cambió. Revisa el caso antes de preparar una respuesta.",
          });
          return;
        }
        response.json({ options: selected, model: context.model });
        return;
      }
      const draft = (
        await this.draftGenerator(context.model, { ...context.input, sofiaPolicy })
      ).trim();
      if (!draft || draft.length > 2000) {
        response
          .status(502)
          .json({ error: "OpenAI devolvió un borrador vacío o demasiado largo." });
        return;
      }
      const latest = await assistance.load(
        dealerId,
        conversationId,
        access.role === "advisor" ? access.userId : null,
      );
      if (
        !latest ||
        latest.blockReason ||
        !sameAssistanceContext(guard, latest) ||
        !(await agentStillCurrent())
      ) {
        response.status(409).json({
          error: "La atención cambió mientras se generaba el borrador. Actualiza el caso.",
        });
        return;
      }
      response.json({ draft, model: context.model });
    } catch (error) {
      if (!response.headersSent)
        response.status(502).json({
          error:
            error instanceof Error && error.message.includes("status ")
              ? "OpenAI no pudo generar el borrador. Inténtalo de nuevo."
              : "No pudimos generar el borrador.",
        });
    }
  }

  private async authorize(
    request: Request,
    response: Response,
    dealerId: string,
  ): Promise<{ userId: string; role: "manager" | "advisor" } | undefined> {
    const user = await dealerUser(this.pool, request, response);
    if (!user) return undefined;
    if (!UUID.test(dealerId)) {
      response.status(400).json({ error: "El dealer no es válido." });
      return undefined;
    }
    if (!(await isMember(this.pool, user.id, dealerId))) {
      response.status(403).json({ error: "No tienes acceso a este dealer." });
      return undefined;
    }
    if (await isTenantManager(this.pool, user.id, dealerId))
      return { userId: user.id, role: "manager" };
    if (await isTenantAdvisor(this.pool, user.id, dealerId))
      return { userId: user.id, role: "advisor" };
    response.status(403).json({ error: "Esta función requiere un asesor o gestor del dealer." });
    return undefined;
  }

  private queryDealerId(request: Request): string {
    return typeof request.query.dealerId === "string" ? request.query.dealerId : "";
  }
}

function parseAgentInput(value: unknown): AgentInput | undefined {
  const body = record(value);
  if (
    !body ||
    Object.keys(body).some(
      (key) =>
        !["dealerId", "name", "instructions", "model", "knowledgeBase", "enabled"].includes(key),
    )
  )
    return undefined;
  const dealerId = typeof body.dealerId === "string" ? body.dealerId : "";
  const name = typeof body.name === "string" ? body.name.trim() : "";
  const instructions = typeof body.instructions === "string" ? body.instructions.trim() : "";
  const model = typeof body.model === "string" ? body.model.trim() : "";
  const knowledgeBase = typeof body.knowledgeBase === "string" ? body.knowledgeBase.trim() : "";
  if (
    !UUID.test(dealerId) ||
    !name ||
    name.length > 80 ||
    !instructions ||
    instructions.length > MAX_INSTRUCTIONS ||
    !model ||
    knowledgeBase.length > MAX_KNOWLEDGE ||
    (body.enabled !== undefined && typeof body.enabled !== "boolean")
  )
    return undefined;
  return {
    dealerId,
    name,
    instructions,
    model,
    knowledgeBase,
    enabled: body.enabled === true,
    userId: "",
  };
}

function reserveDraftAttempt(key: string): boolean {
  const now = Date.now();
  const recent = (agentDraftAttempts.get(key) ?? []).filter((attempt) => now - attempt < 60_000);
  if (recent.length >= 5) {
    agentDraftAttempts.set(key, recent);
    return false;
  }
  recent.push(now);
  agentDraftAttempts.set(key, recent);
  return true;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function isUniqueViolation(error: unknown): boolean {
  return record(error)?.code === "23505";
}

type InventoryProposalCriteria = {
  requested: string;
  alternatives: string[];
  budgetUsd: number;
  condition?: "new" | "used";
};
type InventoryProposalCandidate = {
  unit: AvailableInventoryUnit;
  reason: "solicitado" | "alternativa";
};

function parseInventoryProposalCriteria(value: unknown): InventoryProposalCriteria | undefined {
  const body = record(value);
  if (
    !body ||
    Object.keys(body).some(
      (key) => !["requested", "alternatives", "budgetUsd", "condition"].includes(key),
    )
  )
    return undefined;
  const requested = typeof body.requested === "string" ? body.requested.trim() : "";
  const alternatives = body.alternatives;
  const budgetUsd = body.budgetUsd;
  const condition = body.condition;
  if (
    !requested ||
    requested.length > 80 ||
    !Array.isArray(alternatives) ||
    alternatives.length > 5 ||
    alternatives.some((name) => typeof name !== "string" || !name.trim() || name.length > 80) ||
    typeof budgetUsd !== "number" ||
    !Number.isFinite(budgetUsd) ||
    budgetUsd <= 0 ||
    budgetUsd > 10_000_000 ||
    (condition !== undefined && condition !== "new" && condition !== "used")
  )
    return undefined;
  return {
    requested,
    alternatives: alternatives.map((name: string) => name.trim()),
    budgetUsd,
    condition: condition as "new" | "used" | undefined,
  };
}

function filterInventoryProposalCandidates(
  units: AvailableInventoryUnit[],
  criteria: InventoryProposalCriteria,
): InventoryProposalCandidate[] {
  const names = [criteria.requested, ...criteria.alternatives].map((name) =>
    name.toLocaleLowerCase("es"),
  );
  return units
    .flatMap((unit) => {
      const model = unit.model.toLocaleLowerCase("es");
      const full = `${unit.make} ${unit.model}`.toLocaleLowerCase("es");
      const rank = names.findIndex((name) => name === model || name === full);
      if (
        rank < 0 ||
        unit.currency !== "USD" ||
        unit.priceCents > Math.round(criteria.budgetUsd * 100) ||
        (criteria.condition && unit.condition !== criteria.condition)
      )
        return [];
      return [
        { unit, rank, reason: rank === 0 ? ("solicitado" as const) : ("alternativa" as const) },
      ];
    })
    .sort((left, right) => left.rank - right.rank || left.unit.priceCents - right.unit.priceCents)
    .slice(0, 12)
    .map(({ unit, reason }) => ({ unit, reason }));
}

function parseInventoryProposalSelection(
  value: string,
  candidates: InventoryProposalCandidate[],
): InventoryProposalCandidate[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return undefined;
  }
  const vins = record(parsed)?.vins;
  if (!Array.isArray(vins) || vins.length > 3 || vins.some((vin) => typeof vin !== "string"))
    return undefined;
  const allowed = new Map(candidates.map((candidate) => [candidate.unit.vin, candidate]));
  const unique = new Set<string>();
  const result: InventoryProposalCandidate[] = [];
  for (const vin of vins as string[]) {
    const candidate = allowed.get(vin);
    if (!candidate || unique.has(vin)) return undefined;
    unique.add(vin);
    result.push(candidate);
  }
  return result;
}
