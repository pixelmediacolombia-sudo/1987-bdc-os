import express, { type Request, type Response } from "express";
import type { Pool } from "pg";
import { dealerUser, isMember, UUID, withTenant } from "@/features/contacts/presentation/http/contacts.route-helpers";

export type ConversationAgentDraftInput = {
  instructions: string;
  knowledgeBase: string;
  transcript: Array<{ direction: string; senderType: string; content: string; createdAt: string }>;
  activeFacts: Record<string, string>;
  objectives: Array<{ objectiveType: string; asked: boolean; answered: boolean; skipped: boolean }>;
};
type DraftGenerator = (model: string, input: ConversationAgentDraftInput) => Promise<string>;
type AgentRow = { id: string; name: string; instructions: string; model: string; knowledgeBase: string; enabled: boolean; createdAt: Date | string; updatedAt: Date | string };
const FIELDS = `id::text AS id,name,instructions,model,knowledge_base AS "knowledgeBase",enabled,created_at AS "createdAt",updated_at AS "updatedAt"`;
const MAX_INSTRUCTIONS = 3000;
const MAX_KNOWLEDGE = 6000;
const agentDraftAttempts = new Map<string, number[]>();

export function createConversationAgentsRouter(pool: Pool, enabled: boolean, allowedModels: string[], draftGenerator?: DraftGenerator): express.Router {
  const router = express.Router();
  router.get("/conversation-agents/models", async (request, response) => {
    const access = await authorize(pool, request, response, queryDealerId(request));
    if (!access) return;
    if (!enabled) { response.status(404).json({ error: "Esta función todavía no está habilitada." }); return; }
    response.json({ models: allowedModels, providerConfigured: Boolean(draftGenerator) });
  });
  router.get("/conversation-agents", async (request, response) => {
    try {
      const dealerId = queryDealerId(request);
      if (!await authorize(pool, request, response, dealerId)) return;
      if (!enabled) { response.status(404).json({ error: "Esta función todavía no está habilitada." }); return; }
      const agents = await withTenant(pool, dealerId, async (client) => (await client.query<AgentRow>(
        `SELECT ${FIELDS} FROM public.conversation_agents WHERE tenant_id=$1::uuid ORDER BY lower(name),id`, [dealerId],
      )).rows);
      response.json({ agents });
    } catch { if (!response.headersSent) response.status(500).json({ error: "No pudimos cargar los asistentes." }); }
  });
  router.post("/conversation-agents", async (request, response) => {
    try {
      const access = parseAgentInput(request.body);
      if (!access) { response.status(400).json({ error: "Revisa los datos del asistente." }); return; }
      const principal = await authorize(pool, request, response, access.dealerId);
      if (!principal) return;
      access.userId = principal.userId;
      if (!enabled) { response.status(404).json({ error: "Esta función todavía no está habilitada." }); return; }
      if (!allowedModels.includes(access.model)) { response.status(422).json({ error: "Selecciona un modelo permitido." }); return; }
      const agent = await withTenant(pool, access.dealerId, async (client) => (await client.query<AgentRow>(
        `INSERT INTO public.conversation_agents (tenant_id,name,instructions,model,knowledge_base,enabled,created_by_user_id,updated_by_user_id)
         VALUES ($1::uuid,$2,$3,$4,$5,false,$6::uuid,$6::uuid) RETURNING ${FIELDS}`,
        [access.dealerId, access.name, access.instructions, access.model, access.knowledgeBase, access.userId],
      )).rows[0]);
      response.status(201).json({ agent });
    } catch (error) {
      if (!response.headersSent && isUniqueViolation(error)) { response.status(409).json({ error: "Ya existe un asistente con ese nombre en este dealer." }); return; }
      if (!response.headersSent) response.status(500).json({ error: "No pudimos crear el asistente." });
    }
  });
  router.put("/conversation-agents/:agentId", async (request, response) => {
    try {
      const access = parseAgentInput(request.body);
      const agentId = typeof request.params.agentId === "string" ? request.params.agentId : "";
      if (!access || !UUID.test(agentId)) { response.status(400).json({ error: "Revisa los datos del asistente." }); return; }
      const principal = await authorize(pool, request, response, access.dealerId);
      if (!principal) return;
      access.userId = principal.userId;
      if (!enabled) { response.status(404).json({ error: "Esta función todavía no está habilitada." }); return; }
      if (!allowedModels.includes(access.model)) { response.status(422).json({ error: "Selecciona un modelo permitido." }); return; }
      const agent = await withTenant(pool, access.dealerId, async (client) => (await client.query<AgentRow>(
        `UPDATE public.conversation_agents SET name=$3,instructions=$4,model=$5,knowledge_base=$6,enabled=$7,updated_by_user_id=$8::uuid,updated_at=now()
          WHERE tenant_id=$1::uuid AND id=$2::uuid RETURNING ${FIELDS}`,
        [access.dealerId, agentId, access.name, access.instructions, access.model, access.knowledgeBase, access.enabled, access.userId],
      )).rows[0]);
      if (!agent) { response.status(404).json({ error: "No encontramos ese asistente." }); return; }
      response.json({ agent });
    } catch (error) {
      if (!response.headersSent && isUniqueViolation(error)) { response.status(409).json({ error: "Ya existe un asistente con ese nombre en este dealer." }); return; }
      if (!response.headersSent) response.status(500).json({ error: "No pudimos guardar el asistente." });
    }
  });
  router.post("/conversation-agents/:agentId/draft", async (request, response) => {
    try {
      const body = record(request.body);
      const dealerId = typeof body?.dealerId === "string" ? body.dealerId : "";
      const conversationId = typeof body?.conversationId === "string" ? body.conversationId : "";
      if (body?.confirmExternalProcessing !== true) { response.status(400).json({ error: "Confirma el envío del contexto a OpenAI para continuar." }); return; }
      const access = await authorize(pool, request, response, dealerId);
      if (!access) return;
      if (!enabled) { response.status(404).json({ error: "Esta función todavía no está habilitada." }); return; }
      const agentId = typeof request.params.agentId === "string" ? request.params.agentId : "";
      if (!UUID.test(agentId) || !UUID.test(conversationId)) { response.status(400).json({ error: "El asistente o la conversación no son válidos." }); return; }
      if (!draftGenerator) { response.status(503).json({ error: "La conexión con OpenAI no está configurada." }); return; }
      const context = await withTenant(pool, dealerId, async (client) => {
        const agent = (await client.query<{ instructions: string; knowledgeBase: string; model: string; enabled: boolean }>(
          `SELECT instructions,knowledge_base AS "knowledgeBase",model,enabled FROM public.conversation_agents WHERE tenant_id=$1::uuid AND id=$2::uuid`, [dealerId, agentId],
        )).rows[0];
        if (!agent) return { kind: "agentMissing" as const };
        if (!agent.enabled) return { kind: "agentDisabled" as const };
        if (!allowedModels.includes(agent.model)) return { kind: "modelInvalid" as const };
        const conversation = (await client.query<{ contactId: string }>(
          `SELECT contact_id::text AS "contactId" FROM public.conversations WHERE tenant_id=$1::uuid AND id=$2::uuid AND state='open'`, [dealerId, conversationId],
        )).rows[0];
        if (!conversation) return { kind: "conversationMissing" as const };
        const transcript = (await client.query<{ direction: string; senderType: string; content: string; createdAt: Date | string }>(
          `SELECT direction,sender_type AS "senderType",left(content,2000) AS content,created_at AS "createdAt" FROM public.messages WHERE tenant_id=$1::uuid AND conversation_id=$2::uuid ORDER BY created_at DESC,id DESC LIMIT 12`, [dealerId, conversationId],
        )).rows.reverse();
        const facts = (await client.query<{ key: string; value: string }>(
          `SELECT DISTINCT ON (key) key,value FROM public.facts WHERE tenant_id=$1::uuid AND contact_id=$2::uuid AND active=true ORDER BY key,observed_at DESC`, [dealerId, conversation.contactId],
        )).rows;
        const objectives = (await client.query<{ objectiveType: string; asked: boolean; answered: boolean; skipped: boolean }>(
          `SELECT objective_type AS "objectiveType",asked,answered,skipped FROM public.objectives WHERE tenant_id=$1::uuid AND contact_id=$2::uuid ORDER BY objective_type`, [dealerId, conversation.contactId],
        )).rows;
        return { kind: "ready" as const, model: agent.model, input: { instructions: agent.instructions, knowledgeBase: agent.knowledgeBase, transcript: transcript.map((message) => ({ ...message, createdAt: new Date(message.createdAt).toISOString() })), activeFacts: Object.fromEntries(facts.map((fact) => [fact.key, fact.value])), objectives } };
      });
      if (context.kind === "agentMissing") { response.status(404).json({ error: "No encontramos ese asistente." }); return; }
      if (context.kind === "agentDisabled") { response.status(409).json({ error: "Activa el asistente antes de generar un borrador." }); return; }
      if (context.kind === "modelInvalid") { response.status(422).json({ error: "El modelo guardado ya no está permitido." }); return; }
      if (context.kind === "conversationMissing") { response.status(404).json({ error: "No encontramos una conversación abierta en este dealer." }); return; }
      if (!reserveDraftAttempt(`${dealerId}:${access.userId}`)) { response.status(429).json({ error: "Alcanzaste el límite local de borradores. Espera un minuto e inténtalo de nuevo." }); return; }
      const draft = (await draftGenerator(context.model, context.input)).trim();
      if (!draft || draft.length > 2000) { response.status(502).json({ error: "OpenAI devolvió un borrador vacío o demasiado largo." }); return; }
      response.json({ draft, model: context.model });
    } catch (error) {
      if (!response.headersSent) response.status(502).json({ error: error instanceof Error && error.message.includes("status ") ? "OpenAI no pudo generar el borrador. Inténtalo de nuevo." : "No pudimos generar el borrador." });
    }
  });
  return router;
}

async function authorize(pool: Pool, request: Request, response: Response, dealerId: string): Promise<{ userId: string } | undefined> {
  const user = await dealerUser(pool, request, response);
  if (!user) return undefined;
  if (!UUID.test(dealerId)) { response.status(400).json({ error: "El dealer no es válido." }); return undefined; }
  if (!await isMember(pool, user.id, dealerId)) { response.status(403).json({ error: "No tienes acceso a este dealer." }); return undefined; }
  return { userId: user.id };
}
function queryDealerId(request: Request): string { return typeof request.query.dealerId === "string" ? request.query.dealerId : ""; }
function record(value: unknown): Record<string, unknown> | undefined { return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined; }
function parseAgentInput(value: unknown): { dealerId: string; name: string; instructions: string; model: string; knowledgeBase: string; enabled: boolean; userId: string } | undefined {
  const body = record(value);
  if (!body || Object.keys(body).some((key) => !["dealerId","name","instructions","model","knowledgeBase","enabled"].includes(key))) return undefined;
  const dealerId = typeof body.dealerId === "string" ? body.dealerId : "";
  const name = typeof body.name === "string" ? body.name.trim() : "";
  const instructions = typeof body.instructions === "string" ? body.instructions.trim() : "";
  const model = typeof body.model === "string" ? body.model.trim() : "";
  const knowledgeBase = typeof body.knowledgeBase === "string" ? body.knowledgeBase.trim() : "";
  if (!UUID.test(dealerId) || !name || name.length > 80 || !instructions || instructions.length > MAX_INSTRUCTIONS || !model || knowledgeBase.length > MAX_KNOWLEDGE || (body.enabled !== undefined && typeof body.enabled !== "boolean")) return undefined;
  return { dealerId,name,instructions,model,knowledgeBase,enabled:body.enabled === true,userId:"" };
}
function reserveDraftAttempt(key: string): boolean {
  const now = Date.now();
  const recent = (agentDraftAttempts.get(key) ?? []).filter((attempt) => now - attempt < 60_000);
  if (recent.length >= 5) { agentDraftAttempts.set(key, recent); return false; }
  recent.push(now);
  agentDraftAttempts.set(key, recent);
  return true;
}
function isUniqueViolation(error: unknown): boolean { return record(error)?.code === "23505"; }