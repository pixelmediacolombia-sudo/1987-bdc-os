import express, { type Request, type Response } from "express";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import {
  dealerUser,
  isMember,
  withTenant,
  UUID,
} from "@/features/contacts/presentation/http/contacts.route-helpers";
import {
  AUTOMATION_WORKFLOW_SCHEMA_VERSION,
  validateAutomationWorkflowDefinition,
  type AutomationWorkflowDefinition,
  type AutomationWorkflowIssue,
} from "@/modules/automations/domain/automation-workflow";
import { automationRunStartNode } from "@/modules/automations/domain/automation-engine";
import { AUTOMATION_EVENT_TYPES } from "@/modules/automations/domain/automation-event";
import type { SecretCryptor } from "@/modules/security/application/secret-cryptor.port";
import type { AutomationWorkflowGenerationPort } from "@/modules/automations/application/automation-workflow-generation.port";

const LOCAL_WEBHOOK_RECEIVER_URL = "http://webhook-receiver:3031/events";

function normalizeGeneratedWorkflowIdentifiers(
  value: Record<string, unknown>,
): Record<string, unknown> {
  if (!Array.isArray(value.nodes) || !Array.isArray(value.edges)) return value;
  const nodeIdMap = new Map<string, string>();
  const switchCasesByNodeId = new Map<string, Map<string, string>>();
  const seenNodeIds = new Set<string>();
  const nodes = value.nodes.map((raw) => {
    const node = asRecord(raw);
    if (!node) return raw;
    const oldId = typeof node.id === "string" ? node.id : "";
    let id = oldId;
    if (!UUID.test(id) || seenNodeIds.has(id)) id = randomUUID();
    seenNodeIds.add(id);
    if (oldId && !nodeIdMap.has(oldId)) nodeIdMap.set(oldId, id);
    const next: Record<string, unknown> = { ...node, ...(id ? { id } : {}) };
    if (node.type === "condition.switch") {
      const config = asRecord(node.config);
      if (config && Array.isArray(config.cases)) {
        const seenCaseIds = new Set<string>();
        const caseMap = new Map<string, string>();
        const cases = config.cases.map((rawCase) => {
          const item = asRecord(rawCase);
          if (!item) return rawCase;
          const oldCaseId = typeof item.id === "string" ? item.id : "";
          let caseId = oldCaseId;
          if (!UUID.test(caseId) || seenCaseIds.has(caseId)) caseId = randomUUID();
          seenCaseIds.add(caseId);
          if (oldCaseId) caseMap.set(oldCaseId, caseId);
          if (typeof item.value === "string" && item.value.trim())
            caseMap.set(item.value.trim().toLocaleLowerCase("en-US"), caseId);
          return { ...item, ...(caseId ? { id: caseId } : {}) };
        });
        if (oldId) switchCasesByNodeId.set(oldId, caseMap);
        next.config = { ...config, cases };
      }
    }
    return next;
  });
  const seenEdgeIds = new Set<string>();
  const edges = value.edges.map((raw) => {
    const edge = asRecord(raw);
    if (!edge) return raw;
    let id = typeof edge.id === "string" ? edge.id : "";
    if (!UUID.test(id) || seenEdgeIds.has(id)) id = randomUUID();
    seenEdgeIds.add(id);
    const oldSource = typeof edge.source === "string" ? edge.source : "";
    const oldTarget = typeof edge.target === "string" ? edge.target : "";
    const source = nodeIdMap.get(oldSource) ?? edge.source;
    const target = nodeIdMap.get(oldTarget) ?? edge.target;
    let sourcePort = edge.sourcePort;
    if (typeof sourcePort === "string" && sourcePort.startsWith("case:")) {
      const caseToken = sourcePort.slice("case:".length);
      const caseMap = switchCasesByNodeId.get(oldSource);
      const caseId = caseMap?.get(caseToken) ?? caseMap?.get(caseToken.toLocaleLowerCase("en-US"));
      if (caseId) sourcePort = `case:${caseId}`;
    }
    return { ...edge, id, source, target, sourcePort };
  });
  return { ...value, nodes, edges };
}

function formatWorkflowValidationFeedback(issues: AutomationWorkflowIssue[]): string {
  return issues
    .slice(0, 8)
    .map((issue, index) => {
      const path = issue.path ? ` (${issue.path})` : "";
      const identifier = issue.nodeId
        ? ` nodeId=${issue.nodeId}`
        : issue.edgeId
          ? ` edgeId=${issue.edgeId}`
          : "";
      const message = issue.message.replace(/\s+/g, " ").slice(0, 240);
      return `${index + 1}. ${issue.code}${path}${identifier}: ${message}`;
    })
    .join("\n");
}

type WorkflowRow = {
  id: string;
  name: string;
  draft_definition: unknown;
  draft_revision: number;
  published_definition: unknown | null;
  published_revision: number | null;
  created_at: Date | string;
  updated_at: Date | string;
};
const COLUMNS = `id::text AS id, name, draft_definition, draft_revision, published_definition,
  published_revision, created_at, updated_at`;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function workflowGenerationFailureDetails(
  error: unknown,
  stage: string,
): Record<string, string | number | boolean> {
  if (error instanceof Error) {
    const providerStatus = /^Conversational model request failed with status (\d{3})$/.exec(
      error.message,
    );
    if (providerStatus)
      return { stage, category: "provider_http", status: Number(providerStatus[1]) };
    if (error.name === "AbortError") return { stage, category: "timeout" };
    if (error instanceof SyntaxError) return { stage, category: "invalid_json" };
    if (error.message === "Conversational model returned empty content") {
      const responseDiagnostics = (error as Error & { responseDiagnostics?: unknown })
        .responseDiagnostics;
      const details = asRecord(responseDiagnostics);
      const finishReason = details?.finishReason;
      const refusalPresent = details?.refusalPresent === true;
      const category = refusalPresent
        ? "refusal"
        : finishReason === "length"
          ? "output_limit"
          : "empty_content";
      return {
        stage,
        category,
        ...(typeof details?.choiceCount === "number" ? { choiceCount: details.choiceCount } : {}),
        ...(typeof finishReason === "string" &&
        ["stop", "length", "tool_calls", "content_filter", "function_call"].includes(finishReason)
          ? { finishReason }
          : {}),
        ...(typeof details?.refusalPresent === "boolean"
          ? { refusalPresent: details.refusalPresent }
          : {}),
        ...(typeof details?.completionTokens === "number"
          ? { completionTokens: details.completionTokens }
          : {}),
        ...(typeof details?.reasoningTokens === "number"
          ? { reasoningTokens: details.reasoningTokens }
          : {}),
      };
    }
    if (error.name === "TypeError") return { stage, category: "network" };
    const safeName = ["Error", "TypeError", "SyntaxError", "AbortError"].includes(error.name)
      ? error.name
      : "OtherError";
    return { stage, category: "unexpected", errorName: safeName };
  }
  return { stage, category: "unexpected", errorName: typeof error };
}

function serialize(row: WorkflowRow) {
  return {
    id: row.id,
    name: row.name,
    draft: {
      revision: row.draft_revision,
      definition: row.draft_definition,
      updatedAt: new Date(row.updated_at).toISOString(),
    },
    published:
      row.published_definition === null || row.published_revision === null
        ? null
        : {
            revision: row.published_revision,
            definition: row.published_definition,
            publishedAt: new Date(row.updated_at).toISOString(),
          },
  };
}

export class AutomationWorkflowsController {
  private readonly workflowGenerationAttempts = new Map<string, number[]>();

  constructor(
    private readonly pool: Pool,
    private readonly aiClassificationEnabled = false,
    private readonly messageDeliveryEnabled = false,
    private readonly localOutboxEnabled = false,
    private readonly webhookCryptor?: SecretCryptor,
    private readonly aiWorkflowBuilderEnabled = false,
    private readonly workflowGenerator?: AutomationWorkflowGenerationPort,
  ) {}

  async getAutomationWorkflowFolders(request: Request, response: Response): Promise<void> {
    try {
      const user = await dealerUser(this.pool, request, response);
      if (!user) return;
      const dealerId = typeof request.query.dealerId === "string" ? request.query.dealerId : "";
      if (!(await isMember(this.pool, user.id, dealerId))) {
        response.status(403).json({ error: "No tienes acceso a este dealer." });
        return;
      }
      const folders = await withTenant(
        this.pool,
        dealerId,
        async (client) =>
          (
            await client.query(
              `SELECT f.id::text AS id,f.name,COUNT(w.id)::int AS "workflowCount"
           FROM public.automation_workflow_folders f
           LEFT JOIN public.automation_workflows w ON w.tenant_id=f.tenant_id AND w.folder_id=f.id
          WHERE f.tenant_id=$1::uuid GROUP BY f.id ORDER BY lower(f.name),f.id`,
              [dealerId],
            )
          ).rows,
      );
      response.json({ folders });
    } catch {
      if (!response.headersSent)
        response.status(500).json({ error: "No pudimos cargar las carpetas." });
    }
  }

  async createAutomationWorkflowFolder(request: Request, response: Response): Promise<void> {
    try {
      const user = await dealerUser(this.pool, request, response);
      if (!user) return;
      const body = asRecord(request.body) ?? {};
      const dealerId = typeof body.dealerId === "string" ? body.dealerId : "";
      const name = typeof body.name === "string" ? body.name.trim() : "";
      if (!(await isMember(this.pool, user.id, dealerId))) {
        response.status(403).json({ error: "No tienes acceso a este dealer." });
        return;
      }
      if (!name || name.length > 60) {
        response
          .status(400)
          .json({ error: "El nombre de la carpeta debe tener entre 1 y 60 caracteres." });
        return;
      }
      const folder = await withTenant(
        this.pool,
        dealerId,
        async (client) =>
          (
            await client.query(
              `INSERT INTO public.automation_workflow_folders (tenant_id,name) VALUES ($1::uuid,$2)
         RETURNING id::text AS id,name,0::int AS "workflowCount"`,
              [dealerId, name],
            )
          ).rows[0],
      );
      response.status(201).json({ folder });
    } catch (error) {
      if (!response.headersSent && asRecord(error)?.code === "23505") {
        response
          .status(409)
          .json({ error: "Ya existe una carpeta con ese nombre en este dealer." });
        return;
      }
      if (!response.headersSent)
        response.status(500).json({ error: "No pudimos crear la carpeta." });
    }
  }

  async moveAutomationWorkflowToFolder(request: Request, response: Response): Promise<void> {
    try {
      const user = await dealerUser(this.pool, request, response);
      if (!user) return;
      const body = asRecord(request.body) ?? {};
      const dealerId = typeof body.dealerId === "string" ? body.dealerId : "";
      const workflowId =
        typeof request.params.workflowId === "string" ? request.params.workflowId : "";
      const folderId =
        body.folderId === null
          ? null
          : typeof body.folderId === "string"
            ? body.folderId
            : undefined;
      if (
        !UUID.test(workflowId) ||
        folderId === undefined ||
        (folderId !== null && !UUID.test(folderId)) ||
        !(await isMember(this.pool, user.id, dealerId))
      ) {
        response.status(403).json({ error: "No tienes acceso a este workflow o carpeta." });
        return;
      }
      const result = await withTenant(this.pool, dealerId, async (client) => {
        if (folderId !== null) {
          const folder = await client.query(
            "SELECT 1 FROM public.automation_workflow_folders WHERE tenant_id=$1::uuid AND id=$2::uuid",
            [dealerId, folderId],
          );
          if (folder.rowCount !== 1) return { kind: "folderMissing" as const };
        }
        const workflow = await client.query<{ id: string; folderId: string | null }>(
          `UPDATE public.automation_workflows SET folder_id=$3::uuid,updated_by_user_id=$4::uuid,updated_at=now()
            WHERE tenant_id=$1::uuid AND id=$2::uuid RETURNING id::text AS id,folder_id::text AS "folderId"`,
          [dealerId, workflowId, folderId, user.id],
        );
        return workflow.rowCount === 1
          ? { kind: "moved" as const, workflow: workflow.rows[0] }
          : { kind: "workflowMissing" as const };
      });
      if (result.kind === "folderMissing") {
        response.status(404).json({ error: "No encontramos esa carpeta en este dealer." });
        return;
      }
      if (result.kind === "workflowMissing") {
        response.status(404).json({ error: "No encontramos esa automatización." });
        return;
      }
      response.json({ workflow: result.workflow });
    } catch {
      if (!response.headersSent)
        response.status(500).json({ error: "No pudimos mover la automatización." });
    }
  }

  async getAutomationWorkflows(request: Request, response: Response): Promise<void> {
    try {
      const user = await dealerUser(this.pool, request, response);
      if (!user) return;
      const dealerId = typeof request.query.dealerId === "string" ? request.query.dealerId : "";
      if (!(await isMember(this.pool, user.id, dealerId))) {
        response.status(403).json({ error: "No tienes acceso a este dealer." });
        return;
      }
      const workflows = await withTenant(
        this.pool,
        dealerId,
        async (client) =>
          (
            await client.query(
              `SELECT id::text AS id, name, folder_id::text AS "folderId", draft_revision AS "draftRevision", published_revision AS "publishedRevision", updated_at AS "updatedAt"
           FROM public.automation_workflows WHERE tenant_id=$1::uuid ORDER BY updated_at DESC,id DESC`,
              [dealerId],
            )
          ).rows,
      );
      response.json({ workflows });
    } catch {
      if (!response.headersSent)
        response.status(500).json({ error: "No pudimos cargar las automatizaciones." });
    }
  }

  async createAutomationWorkflows(request: Request, response: Response): Promise<void> {
    try {
      const user = await dealerUser(this.pool, request, response);
      if (!user) return;
      const body = asRecord(request.body) ?? {};
      const dealerId = typeof body.dealerId === "string" ? body.dealerId : "";
      const name = typeof body.name === "string" ? body.name.trim() : "";
      if (!(await isMember(this.pool, user.id, dealerId))) {
        response.status(403).json({ error: "No tienes acceso a este dealer." });
        return;
      }
      if (!name || name.length > 120) {
        response.status(400).json({ error: "El nombre debe tener entre 1 y 120 caracteres." });
        return;
      }
      const suppliedDefinition = body.definition === undefined ? null : asRecord(body.definition);
      if (body.definition !== undefined && !suppliedDefinition) {
        response.status(400).json({ error: "La definición del workflow no es válida." });
        return;
      }
      const definition = suppliedDefinition
        ? { ...suppliedDefinition, name, schemaVersion: AUTOMATION_WORKFLOW_SCHEMA_VERSION }
        : { schemaVersion: AUTOMATION_WORKFLOW_SCHEMA_VERSION, name, nodes: [], edges: [] };
      const validationIssues = validateAutomationWorkflowDefinition(definition);
      if (suppliedDefinition && validationIssues.length) {
        response
          .status(422)
          .json({ error: "La definición no pasa la validación del DSL.", validationIssues });
        return;
      }
      if (JSON.stringify(definition).length > 256_000) {
        response.status(413).json({ error: "La definición supera el tamaño permitido." });
        return;
      }
      const row = await withTenant(
        this.pool,
        dealerId,
        async (client) =>
          (
            await client.query<WorkflowRow>(
              `INSERT INTO public.automation_workflows (tenant_id,name,draft_definition,created_by_user_id,updated_by_user_id)
         VALUES ($1::uuid,$2,$3::jsonb,$4::uuid,$4::uuid) RETURNING ${COLUMNS}`,
              [dealerId, name, JSON.stringify(definition), user.id],
            )
          ).rows[0],
      );
      response.status(201).json({ workflow: serialize(row!), validationIssues });
    } catch {
      if (!response.headersSent)
        response.status(500).json({ error: "No pudimos crear el borrador." });
    }
  }

  async generateAutomationWorkflow(request: Request, response: Response): Promise<void> {
    let generationStage = "request";
    try {
      const user = await dealerUser(this.pool, request, response);
      if (!user) return;
      if (!this.aiWorkflowBuilderEnabled || !this.workflowGenerator) {
        response
          .status(503)
          .json({ error: "La generación de workflows con IA no está habilitada en este entorno." });
        return;
      }
      const body = asRecord(request.body) ?? {};
      const dealerId = typeof body.dealerId === "string" ? body.dealerId : "";
      const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
      if (!(await isMember(this.pool, user.id, dealerId))) {
        response.status(403).json({ error: "No tienes acceso a este dealer." });
        return;
      }
      if (body.confirmExternalProcessing !== true) {
        response
          .status(400)
          .json({ error: "Confirma el envío del prompt al proveedor IA antes de generar." });
        return;
      }
      if (prompt.length < 12 || prompt.length > 2000) {
        response
          .status(400)
          .json({ error: "Describe el workflow con entre 12 y 2.000 caracteres." });
        return;
      }
      const now = Date.now();
      const key = `${dealerId}:${user.id}`;
      const attempts = (this.workflowGenerationAttempts.get(key) ?? []).filter(
        (timestamp) => now - timestamp < 60_000,
      );
      if (attempts.length >= 5) {
        response
          .status(429)
          .json({ error: "Alcanzaste el límite local de 5 generaciones por minuto." });
        return;
      }
      attempts.push(now);
      this.workflowGenerationAttempts.set(key, attempts);

      generationStage = "provider_initial";
      let generated = asRecord(await this.workflowGenerator.generate(prompt));
      let clarification =
        typeof generated?.clarification === "string"
          ? generated.clarification.trim().slice(0, 400)
          : "";
      if (clarification) {
        response.json({ clarification });
        return;
      }
      let definition = asRecord(generated?.definition);
      if (!definition || !Array.isArray(definition.nodes) || !Array.isArray(definition.edges)) {
        response
          .status(502)
          .json({ error: "El proveedor no devolvió una definición de workflow válida." });
        return;
      }
      if (
        definition.nodes.length > 100 ||
        definition.edges.length > 200 ||
        JSON.stringify(definition).length > 256_000
      ) {
        response.status(422).json({ error: "El workflow generado supera los límites permitidos." });
        return;
      }
      definition = normalizeGeneratedWorkflowIdentifiers(definition);
      let validationIssues = validateAutomationWorkflowDefinition(definition);
      if (validationIssues.length) {
        console.warn("[Automations] workflow AI proposal failed DSL validation", {
          stage: "initial",
          issueCount: validationIssues.length,
          issueCodes: validationIssues.slice(0, 8).map((issue) => issue.code),
        });
        const validationFeedback = formatWorkflowValidationFeedback(validationIssues);
        generationStage = "provider_correction";
        generated = asRecord(await this.workflowGenerator.generate(prompt, validationFeedback));
        clarification =
          typeof generated?.clarification === "string"
            ? generated.clarification.trim().slice(0, 400)
            : "";
        if (clarification) {
          response.json({ clarification });
          return;
        }
        definition = asRecord(generated?.definition);
        if (!definition || !Array.isArray(definition.nodes) || !Array.isArray(definition.edges)) {
          response.status(502).json({
            error:
              "El proveedor no devolvió una propuesta válida después del intento de corrección.",
          });
          return;
        }
        if (
          definition.nodes.length > 100 ||
          definition.edges.length > 200 ||
          JSON.stringify(definition).length > 256_000
        ) {
          response
            .status(422)
            .json({ error: "La propuesta corregida supera los límites permitidos." });
          return;
        }
        definition = normalizeGeneratedWorkflowIdentifiers(definition);
        validationIssues = validateAutomationWorkflowDefinition(definition);
      }
      if (validationIssues.length) {
        console.warn("[Automations] workflow AI correction still failed DSL validation", {
          stage: "correction",
          issueCount: validationIssues.length,
          issueCodes: validationIssues.slice(0, 8).map((issue) => issue.code),
        });
        const details = [
          ...new Set(
            validationIssues
              .slice(0, 3)
              .map((issue) => issue.message.replace(/\s+/g, " ").slice(0, 180)),
          ),
        ];
        response.status(422).json({
          error: `La propuesta no pasó la validación del DSL después de un reintento. ${details.join(" ")} Ajusta la descripción e inténtalo de nuevo.`,
          validationIssues: validationIssues.slice(0, 8),
        });
        return;
      }
      response.json({ definition });
    } catch (error) {
      console.error(
        "[Automations] workflow AI generation failed",
        workflowGenerationFailureDetails(error, generationStage),
      );
      if (!response.headersSent)
        response.status(502).json({
          error:
            "No pudimos generar el workflow. Intenta simplificar el prompt y revisarlo de nuevo.",
        });
    }
  }

  async getAutomationWorkflowsByWorkflowId(request: Request, response: Response): Promise<void> {
    try {
      const user = await dealerUser(this.pool, request, response);
      if (!user) return;
      const dealerId = typeof request.query.dealerId === "string" ? request.query.dealerId : "";
      const workflowId =
        typeof request.params.workflowId === "string" ? request.params.workflowId : "";
      if (!UUID.test(workflowId) || !(await isMember(this.pool, user.id, dealerId))) {
        response.status(403).json({ error: "No tienes acceso a esta automatización." });
        return;
      }
      const row = await withTenant(
        this.pool,
        dealerId,
        async (client) =>
          (
            await client.query<WorkflowRow>(
              `SELECT ${COLUMNS} FROM public.automation_workflows WHERE tenant_id=$1::uuid AND id=$2::uuid`,
              [dealerId, workflowId],
            )
          ).rows[0],
      );
      if (!row) {
        response.status(404).json({ error: "No encontramos este workflow." });
        return;
      }
      response.json({
        workflow: serialize(row),
        validationIssues: validateAutomationWorkflowDefinition(row.draft_definition),
      });
    } catch {
      if (!response.headersSent)
        response.status(500).json({ error: "No pudimos cargar el workflow." });
    }
  }

  async replaceAutomationWorkflowsByWorkflowIdDraft(
    request: Request,
    response: Response,
  ): Promise<void> {
    try {
      const user = await dealerUser(this.pool, request, response);
      if (!user) return;
      const body = asRecord(request.body) ?? {};
      const dealerId =
        typeof body.dealerId === "string"
          ? body.dealerId
          : typeof request.query.dealerId === "string"
            ? request.query.dealerId
            : "";
      const workflowId =
        typeof request.params.workflowId === "string" ? request.params.workflowId : "";
      const expectedRevision = body.expectedRevision;
      const definition = asRecord(body.definition);
      if (!UUID.test(workflowId) || !(await isMember(this.pool, user.id, dealerId))) {
        response.status(403).json({ error: "No tienes acceso a este workflow." });
        return;
      }
      if (!Number.isInteger(expectedRevision) || Number(expectedRevision) < 1 || !definition) {
        response.status(400).json({ error: "El borrador y su revisión actual son obligatorios." });
        return;
      }
      const name = typeof body.name === "string" ? body.name.trim() : "";
      if (!name || name.length > 120) {
        response.status(400).json({ error: "El nombre debe tener entre 1 y 120 caracteres." });
        return;
      }
      const definitionWithName = { ...definition, name };
      const issues = validateAutomationWorkflowDefinition(definitionWithName);
      if (
        issues.some(
          (issue) => issue.code === "unsupported_version" || issue.code === "invalid_definition",
        )
      ) {
        response
          .status(400)
          .json({ error: "La versión del workflow no es compatible.", validationIssues: issues });
        return;
      }
      const serialized = JSON.stringify(definitionWithName);
      if (serialized.length > 256_000) {
        response.status(413).json({ error: "El borrador excede el tamaño permitido." });
        return;
      }
      const updated = await withTenant(
        this.pool,
        dealerId,
        async (client) =>
          (
            await client.query<WorkflowRow>(
              `UPDATE public.automation_workflows SET name=$3,draft_definition=$4::jsonb,draft_revision=draft_revision+1,
            updated_by_user_id=$5::uuid,updated_at=now()
          WHERE tenant_id=$1::uuid AND id=$2::uuid AND draft_revision=$6
          RETURNING ${COLUMNS}`,
              [dealerId, workflowId, name, serialized, user.id, expectedRevision],
            )
          ).rows[0],
      );
      if (!updated) {
        const exists = await withTenant(
          this.pool,
          dealerId,
          async (client) =>
            (
              await client.query(
                "SELECT 1 FROM public.automation_workflows WHERE tenant_id=$1::uuid AND id=$2::uuid",
                [dealerId, workflowId],
              )
            ).rowCount === 1,
        );
        response.status(exists ? 409 : 404).json({
          error: exists
            ? "El borrador cambió en otra sesión. Recárgalo antes de guardar."
            : "No encontramos este workflow.",
        });
        return;
      }
      response.json({ workflow: serialize(updated), validationIssues: issues });
    } catch {
      if (!response.headersSent)
        response.status(500).json({ error: "No pudimos guardar el borrador." });
    }
  }

  async publishAutomationWorkflowsByWorkflowId(
    request: Request,
    response: Response,
  ): Promise<void> {
    try {
      const user = await dealerUser(this.pool, request, response);
      if (!user) return;
      const body = asRecord(request.body) ?? {};
      const dealerId = typeof body.dealerId === "string" ? body.dealerId : "";
      const workflowId =
        typeof request.params.workflowId === "string" ? request.params.workflowId : "";
      const expectedRevision = body.expectedRevision;
      if (
        !UUID.test(workflowId) ||
        !Number.isInteger(expectedRevision) ||
        Number(expectedRevision) < 1 ||
        !(await isMember(this.pool, user.id, dealerId))
      ) {
        response
          .status(403)
          .json({ error: "No tienes acceso a este workflow o la revisión no es válida." });
        return;
      }
      const result = await withTenant(this.pool, dealerId, async (client) => {
        const current = await client.query<WorkflowRow>(
          `SELECT ${COLUMNS} FROM public.automation_workflows WHERE tenant_id=$1::uuid AND id=$2::uuid FOR UPDATE`,
          [dealerId, workflowId],
        );
        const row = current.rows[0];
        if (!row) return { kind: "missing" as const };
        if (row.draft_revision !== Number(expectedRevision)) return { kind: "conflict" as const };
        const issues = validateAutomationWorkflowDefinition(row.draft_definition);
        if (issues.length) return { kind: "invalid" as const, issues };
        const definition = asRecord(row.draft_definition);
        const nodes =
          definition && Array.isArray(definition.nodes) ? definition.nodes.map(asRecord) : [];
        const effects = nodes.filter(
          (node) =>
            node &&
            ![
              "trigger.event",
              "condition.if",
              "condition.switch",
              "flow.wait",
              "flow.end",
            ].includes(String(node.type)),
        );
        const supportedActions = new Set([
          "conversation.evaluate_messages",
          "conversation.classify_intent",
          "opportunity.update_stage",
          "opportunity.assign",
          "appointment.update_status",
          "contact.manage_tag",
          "contact.update_field",
          "conversation.assign",
          "conversation.assign_round_robin",
          "conversation.update_read_status",
          "task.create",
          "notification.create",
          "message.send",
        ]);
        if (
          !effects.some((node) => node && supportedActions.has(String(node.type))) ||
          effects.some((node) => !node || !supportedActions.has(String(node.type)))
        ) {
          return { kind: "unsupported" as const };
        }
        if (
          !this.aiClassificationEnabled &&
          effects.some((node) => node?.type === "conversation.classify_intent")
        )
          return { kind: "aiDisabled" as const };
        if (!this.messageDeliveryEnabled && effects.some((node) => node?.type === "message.send"))
          return { kind: "providerDisabled" as const };
        for (const node of effects) {
          if (node?.type === "conversation.assign_round_robin") {
            const ids = asRecord(node.config)?.advisorIds;
            if (!Array.isArray(ids)) return { kind: "invalidAssignee" as const };
            const members = await client.query<{ id: string }>(
              `SELECT m.user_id::text AS id FROM public.user_tenant_memberships m JOIN public.app_users u ON u.id=m.user_id
               WHERE m.tenant_id=$1::uuid AND m.user_id=ANY($2::uuid[]) AND m.role='advisor' AND u.account_type='user' AND u.status='active'`,
              [dealerId, ids],
            );
            if (members.rows.length !== ids.length) return { kind: "invalidAssignee" as const };
            continue;
          }
          if (
            !node ||
            (node.type !== "conversation.assign" &&
              node.type !== "opportunity.assign" &&
              node.type !== "task.create" &&
              node.type !== "notification.create")
          )
            continue;
          const assigneeField =
            node.type === "notification.create" ? "recipientUserId" : "assignedUserId";
          const config = asRecord(node.config);
          if (!config || !(assigneeField in config) || config[assigneeField] === null) continue;
          const assignee = await client.query(
            `SELECT 1 FROM public.user_tenant_memberships AS m JOIN public.app_users AS u ON u.id=m.user_id
              WHERE m.tenant_id=$1::uuid AND m.user_id=$2::uuid AND m.role='advisor' AND u.account_type='user' AND u.status='active'`,
            [dealerId, config[assigneeField]],
          );
          if (assignee.rowCount !== 1) return { kind: "invalidAssignee" as const };
        }
        const published = await client.query<WorkflowRow>(
          `UPDATE public.automation_workflows SET published_definition=draft_definition,published_revision=draft_revision,
                  updated_by_user_id=$3::uuid,updated_at=now()
            WHERE tenant_id=$1::uuid AND id=$2::uuid AND draft_revision=$4 RETURNING ${COLUMNS}`,
          [dealerId, workflowId, user.id, expectedRevision],
        );
        return { kind: "published" as const, row: published.rows[0]! };
      });
      if (result.kind === "missing") {
        response.status(404).json({ error: "No encontramos este workflow." });
        return;
      }
      if (result.kind === "conflict") {
        response.status(409).json({ error: "El borrador cambió. Recárgalo antes de publicar." });
        return;
      }
      if (result.kind === "invalid") {
        response.status(400).json({
          error: "Corrige los errores del workflow antes de publicar.",
          validationIssues: result.issues,
        });
        return;
      }
      if (result.kind === "unsupported") {
        response
          .status(400)
          .json({ error: "Solo se pueden publicar workflows con acciones CRM ya implementadas." });
        return;
      }
      if (result.kind === "aiDisabled") {
        response
          .status(400)
          .json({ error: "La clasificación con IA no está habilitada en este entorno." });
        return;
      }
      if (result.kind === "providerDisabled") {
        response
          .status(400)
          .json({ error: "El envío por Meta no está habilitado en este entorno." });
        return;
      }
      if (result.kind === "invalidAssignee") {
        response
          .status(400)
          .json({ error: "El asesor seleccionado debe pertenecer al dealer y estar activo." });
        return;
      }
      response.json({ workflow: serialize(result.row), validationIssues: [] });
    } catch {
      if (!response.headersSent)
        response.status(500).json({ error: "No pudimos publicar el workflow." });
    }
  }

  async getAutomationWorkflowsByWorkflowIdRuns(
    request: Request,
    response: Response,
  ): Promise<void> {
    try {
      const user = await dealerUser(this.pool, request, response);
      if (!user) return;
      const dealerId = typeof request.query.dealerId === "string" ? request.query.dealerId : "";
      const workflowId =
        typeof request.params.workflowId === "string" ? request.params.workflowId : "";
      if (!UUID.test(workflowId) || !(await isMember(this.pool, user.id, dealerId))) {
        response.status(403).json({ error: "No tienes acceso a estas ejecuciones." });
        return;
      }
      const parsedLimit = Number(request.query.limit ?? 50);
      const limit = Number.isInteger(parsedLimit) ? Math.max(1, Math.min(parsedLimit, 100)) : 50;
      const runs = await withTenant(
        this.pool,
        dealerId,
        async (client) =>
          (
            await client.query(
              `SELECT r.id::text AS id,r.status,r.generation,r.event_type AS "eventType",r.workflow_revision AS "workflowRevision",
                r.current_node_id::text AS "currentNodeId",r.attempts,r.available_at AS "availableAt",r.last_error AS "lastError",
                r.created_at AS "createdAt",r.started_at AS "startedAt",r.finished_at AS "finishedAt",
                COALESCE(jsonb_agg(jsonb_build_object('nodeId',s.node_id,'nodeType',s.node_type,'status',s.status,'attempts',s.attempts,
                  'output',s.output_snapshot,'delivery',CASE WHEN d.id IS NULL THEN NULL ELSE jsonb_build_object('id',d.id::text,'status',d.status,'channel',d.channel,'attempts',d.attempts,'providerStatus',d.provider_status,'providerStatusAt',d.provider_status_at,'lastError',d.last_error,'updatedAt',d.updated_at,'canResolveLocally',$4::boolean) END,'error',s.error_message,'startedAt',s.started_at,'finishedAt',s.finished_at)
                  ORDER BY s.started_at,s.id) FILTER (WHERE s.id IS NOT NULL),'[]'::jsonb) AS steps
           FROM public.automation_runs r LEFT JOIN public.automation_run_steps s ON s.tenant_id=r.tenant_id AND s.run_id=r.id LEFT JOIN public.automation_message_deliveries d ON d.tenant_id=s.tenant_id AND d.run_id=s.run_id AND d.node_id=s.node_id
          WHERE r.tenant_id=$1::uuid AND r.workflow_id=$2::uuid GROUP BY r.id ORDER BY r.created_at DESC,r.id DESC LIMIT $3`,
              [dealerId, workflowId, limit, this.localOutboxEnabled],
            )
          ).rows,
      );
      response.json({ runs });
    } catch {
      if (!response.headersSent)
        response.status(500).json({ error: "No pudimos cargar las ejecuciones." });
    }
  }

  async getAutomationWebhookDeliveries(request: Request, response: Response): Promise<void> {
    try {
      const user = await dealerUser(this.pool, request, response);
      if (!user) return;
      const dealerId = typeof request.query.dealerId === "string" ? request.query.dealerId : "";
      if (!UUID.test(dealerId) || !(await isMember(this.pool, user.id, dealerId))) {
        response.status(403).json({ error: "No tienes acceso a estas entregas." });
        return;
      }
      const parsedLimit = Number(request.query.limit ?? 50);
      const limit = Number.isInteger(parsedLimit) ? Math.max(1, Math.min(parsedLimit, 100)) : 50;
      const deliveries = await withTenant(
        this.pool,
        dealerId,
        async (client) =>
          (
            await client.query(
              `SELECT d.id::text AS id,d.event_id::text AS "eventId",d.event_type AS "eventType",
                d.status,d.attempts,d.response_status AS "responseStatus",d.last_error AS "lastError",
                d.created_at AS "createdAt",d.updated_at AS "updatedAt",d.delivered_at AS "deliveredAt",
                e.origin,e.entity_type AS "entityType"
           FROM public.automation_webhook_deliveries d
           JOIN public.automation_event_outbox e ON e.tenant_id=d.tenant_id AND e.id=d.event_id
          WHERE d.tenant_id=$1::uuid ORDER BY d.created_at DESC,d.id DESC LIMIT $2`,
              [dealerId, limit],
            )
          ).rows,
      );
      response.json({ deliveries });
    } catch {
      if (!response.headersSent)
        response.status(500).json({ error: "No pudimos cargar las entregas de webhooks." });
    }
  }

  async getAutomationWebhookSettings(request: Request, response: Response): Promise<void> {
    try {
      if (!this.localOutboxEnabled) {
        response.status(404).json({
          error: "La configuración local de webhooks no está disponible en este entorno.",
        });
        return;
      }
      const user = await dealerUser(this.pool, request, response);
      if (!user) return;
      const dealerId = typeof request.query.dealerId === "string" ? request.query.dealerId : "";
      if (!UUID.test(dealerId) || !(await isMember(this.pool, user.id, dealerId))) {
        response.status(403).json({ error: "No tienes acceso a esta configuración." });
        return;
      }
      const settings = await withTenant(
        this.pool,
        dealerId,
        async (client) =>
          (
            await client.query<{
              enabled: boolean;
              receiver_url: string;
              event_types: string[];
              encrypted_signing_secret: string | null;
              updated_at: Date | string;
            }>(
              `SELECT enabled,receiver_url,event_types,encrypted_signing_secret,updated_at FROM public.automation_webhook_settings WHERE tenant_id=$1::uuid`,
              [dealerId],
            )
          ).rows[0],
      );
      response.json({
        settings: {
          enabled: settings?.enabled ?? false,
          receiverUrl: settings?.receiver_url ?? LOCAL_WEBHOOK_RECEIVER_URL,
          eventTypes: settings?.event_types ?? [
            "contact.created",
            "contact.updated",
            "message.received",
          ],
          secretConfigured: Boolean(settings?.encrypted_signing_secret),
          updatedAt: settings?.updated_at ? new Date(settings.updated_at).toISOString() : null,
          localOnly: true,
        },
        availableEventTypes: AUTOMATION_EVENT_TYPES,
      });
    } catch {
      if (!response.headersSent)
        response
          .status(500)
          .json({ error: "No pudimos cargar la configuración local de webhooks." });
    }
  }

  async saveAutomationWebhookSettings(request: Request, response: Response): Promise<void> {
    try {
      if (!this.localOutboxEnabled || !this.webhookCryptor) {
        response.status(404).json({
          error: "La configuración local de webhooks no está disponible en este entorno.",
        });
        return;
      }
      const user = await dealerUser(this.pool, request, response);
      if (!user) return;
      const body = asRecord(request.body) ?? {};
      const dealerId = typeof body.dealerId === "string" ? body.dealerId : "";
      const enabled = body.enabled === true;
      const receiverUrl = typeof body.receiverUrl === "string" ? body.receiverUrl : "";
      const eventTypes = Array.isArray(body.eventTypes)
        ? [
            ...new Set(
              body.eventTypes.filter((value): value is string => typeof value === "string"),
            ),
          ]
        : [];
      const signingSecret = typeof body.signingSecret === "string" ? body.signingSecret : "";
      if (!UUID.test(dealerId) || !(await isMember(this.pool, user.id, dealerId))) {
        response.status(403).json({ error: "No tienes acceso a esta configuración." });
        return;
      }
      let receiver: URL;
      try {
        receiver = new URL(receiverUrl);
      } catch {
        response.status(400).json({ error: "La URL del receptor no es válida." });
        return;
      }
      if (
        receiver.protocol !== "http:" ||
        !["webhook-receiver", "127.0.0.1", "localhost"].includes(receiver.hostname) ||
        receiver.username ||
        receiver.password ||
        receiver.search ||
        receiver.hash ||
        (receiver.port &&
          (!Number.isInteger(Number(receiver.port)) || Number(receiver.port) > 65535))
      ) {
        response.status(400).json({
          error: "Solo se permiten destinos HTTP de loopback o del receptor Docker local.",
        });
        return;
      }
      if (
        eventTypes.some(
          (eventType) => !(AUTOMATION_EVENT_TYPES as readonly string[]).includes(eventType),
        )
      ) {
        response
          .status(400)
          .json({ error: "La selección contiene un tipo de evento no disponible." });
        return;
      }
      if (enabled && eventTypes.length === 0) {
        response
          .status(400)
          .json({ error: "Selecciona al menos un evento antes de activar las entregas." });
        return;
      }
      if (signingSecret && Buffer.byteLength(signingSecret, "utf8") < 32) {
        response.status(400).json({ error: "El secreto de firma debe tener al menos 32 bytes." });
        return;
      }
      const result = await withTenant(this.pool, dealerId, async (client) => {
        const prior = await client.query<{ encrypted_signing_secret: string | null }>(
          "SELECT encrypted_signing_secret FROM public.automation_webhook_settings WHERE tenant_id=$1::uuid",
          [dealerId],
        );
        const encryptedSecret = signingSecret
          ? this.webhookCryptor!.encrypt(signingSecret)
          : (prior.rows[0]?.encrypted_signing_secret ?? null);
        if (enabled && !encryptedSecret) return { missingSecret: true as const };
        const row = await client.query<{
          enabled: boolean;
          event_types: string[];
          updated_at: Date | string;
        }>(
          `INSERT INTO public.automation_webhook_settings (tenant_id,enabled,receiver_url,encrypted_signing_secret,event_types,updated_at)
           VALUES ($1::uuid,$2,$3,$4,$5::text[],now())
           ON CONFLICT (tenant_id) DO UPDATE SET enabled=EXCLUDED.enabled,receiver_url=EXCLUDED.receiver_url,
             encrypted_signing_secret=EXCLUDED.encrypted_signing_secret,event_types=EXCLUDED.event_types,updated_at=now()
           RETURNING enabled,event_types,updated_at`,
          [dealerId, enabled, receiver.href.replace(/\/$/, ""), encryptedSecret, eventTypes],
        );
        return {
          missingSecret: false as const,
          secretConfigured: Boolean(encryptedSecret),
          settings: row.rows[0]!,
        };
      });
      if (result.missingSecret) {
        response
          .status(400)
          .json({ error: "Guarda un secreto de firma antes de activar las entregas." });
        return;
      }
      response.json({
        settings: {
          enabled: result.settings.enabled,
          receiverUrl: receiver.href.replace(/\/$/, ""),
          eventTypes: result.settings.event_types,
          secretConfigured: result.secretConfigured,
          updatedAt: new Date(result.settings.updated_at).toISOString(),
          localOnly: true,
        },
        availableEventTypes: AUTOMATION_EVENT_TYPES,
      });
    } catch {
      if (!response.headersSent)
        response
          .status(500)
          .json({ error: "No pudimos guardar la configuración local de webhooks." });
    }
  }

  async createAutomationWorkflowLocalTestRun(request: Request, response: Response): Promise<void> {
    try {
      if (!this.localOutboxEnabled) {
        response
          .status(404)
          .json({ error: "Las pruebas locales no están disponibles en este entorno." });
        return;
      }
      const user = await dealerUser(this.pool, request, response);
      if (!user) return;
      const body = asRecord(request.body) ?? {};
      const dealerId = typeof body.dealerId === "string" ? body.dealerId : "";
      const workflowId =
        typeof request.params.workflowId === "string" ? request.params.workflowId : "";
      const eventType = typeof body.eventType === "string" ? body.eventType : "";
      const requestKey = typeof body.requestKey === "string" ? body.requestKey : "";
      if (
        !UUID.test(workflowId) ||
        !UUID.test(requestKey) ||
        !(await isMember(this.pool, user.id, dealerId))
      ) {
        response.status(403).json({ error: "No tienes acceso a esta prueba local." });
        return;
      }
      if (!["contact.created", "contact.updated", "message.received"].includes(eventType)) {
        response
          .status(400)
          .json({ error: "La prueba local admite eventos de contacto o mensaje entrante." });
        return;
      }

      const result = await withTenant(this.pool, dealerId, async (client) => {
        const prior = await client.query<{ id: string; status: string; generation: number }>(
          `SELECT id::text AS id,status,generation FROM public.automation_runs
            WHERE tenant_id=$1::uuid AND workflow_id=$2::uuid AND replay_request_key=$3::uuid`,
          [dealerId, workflowId, requestKey],
        );
        if (prior.rows[0])
          return {
            kind: "existing" as const,
            run: prior.rows[0],
            contactName: "QA Automatizaciones local",
          };

        const workflow = (
          await client.query<WorkflowRow>(
            `SELECT ${COLUMNS} FROM public.automation_workflows WHERE tenant_id=$1::uuid AND id=$2::uuid FOR UPDATE`,
            [dealerId, workflowId],
          )
        ).rows[0];
        if (!workflow) return { kind: "missing" as const };
        const definition = workflow.draft_definition as AutomationWorkflowDefinition;
        const issues = validateAutomationWorkflowDefinition(definition);
        if (issues.length) return { kind: "invalid" as const, issues };
        const trigger = definition.nodes.find((node) => node.type === "trigger.event");
        if (!trigger || trigger.config.eventType !== eventType)
          return { kind: "trigger" as const, triggerType: trigger?.config.eventType ?? null };

        const allowedNodes = new Set([
          "trigger.event",
          "condition.if",
          "condition.switch",
          "flow.wait",
          "flow.end",
          "contact.manage_tag",
          "contact.update_field",
          "task.create",
          "notification.create",
          "conversation.evaluate_messages",
          "conversation.assign",
          "conversation.assign_round_robin",
          "conversation.update_read_status",
          "message.send",
        ]);
        const unsupported = definition.nodes.find((node) => !allowedNodes.has(node.type));
        if (unsupported?.type === "conversation.classify_intent") return { kind: "ai" as const };
        if (unsupported) return { kind: "unsupported" as const, nodeType: unsupported.type };
        if (
          definition.nodes.some((node) => node.type === "message.send") &&
          (eventType !== "message.received" || !this.localOutboxEnabled)
        ) {
          return { kind: "provider" as const };
        }

        const migrated = (
          await client.query<{ owner: string; approved_revision: number; source_definition: any }>(
            "SELECT owner,approved_revision,source_definition FROM public.workflow_migration_items WHERE tenant_id=$1 AND workflow_id=$2",
            [dealerId, workflowId],
          )
        ).rows[0];
        if (
          migrated &&
          (migrated.owner !== "hgs" || migrated.approved_revision !== workflow.draft_revision)
        )
          return { kind: "migrationBlocked" as const };
        const qaChannel =
          migrated?.source_definition.steps.find((s: any) => s.type === "channel.equals")?.config
            .channel ?? "messenger";
        const fixtureId = migrated
          ? `qa-local:automation:apx-g06:${workflowId}`
          : `qa-local:automation:${dealerId}`;
        const existingQa = migrated
          ? (
              await client.query<{ id: string }>(
                "SELECT id::text AS id FROM public.contacts WHERE tenant_id=$1 AND provider_contact_id=$2",
                [dealerId, fixtureId],
              )
            ).rows[0]
          : null;
        const contact =
          existingQa ??
          (
            await client.query<{ id: string }>(
              `INSERT INTO public.contacts (tenant_id,provider_contact_id,display_name,preferred_language,consent_state)
           VALUES ($1::uuid,$2,'QA Automatizaciones local','es','granted')
           ON CONFLICT (tenant_id,provider_contact_id) DO UPDATE SET display_name=EXCLUDED.display_name,
             preferred_language=EXCLUDED.preferred_language,consent_state=EXCLUDED.consent_state,updated_at=now()
           RETURNING id::text AS id`,
              [dealerId, fixtureId],
            )
          ).rows[0]!;
        let entityId = contact.id;
        let payload: Record<string, unknown>;
        if (eventType === "contact.created") payload = { source: "manual" };
        else if (eventType === "contact.updated") payload = { changedFields: ["displayName"] };
        else {
          const conversation = (
            await client.query<{ id: string }>(
              `INSERT INTO public.conversations (tenant_id,contact_id,provider_conversation_id,channel,state)
             VALUES ($1::uuid,$2::uuid,$3,$4,'open') RETURNING id::text AS id`,
              [dealerId, contact.id, `qa-local:automation:${randomUUID()}`, qaChannel],
            )
          ).rows[0]!;
          entityId = (
            await client.query<{ id: string }>(
              `INSERT INTO public.messages (tenant_id,conversation_id,direction,sender_type,content)
             VALUES ($1::uuid,$2::uuid,'inbound','client','Mensaje de prueba local de automatizaciones') RETURNING id::text AS id`,
              [dealerId, conversation.id],
            )
          ).rows[0]!.id;
          payload = {
            conversationId: conversation.id,
            contactId: contact.id,
            channel: qaChannel,
            senderType: "client",
          };
          await client.query(
            `UPDATE public.automation_event_outbox SET status='completed',dispatched_at=now(),last_error=NULL
              WHERE tenant_id=$1::uuid AND entity_id=$2::uuid AND event_type='message.received' AND status='pending'`,
            [dealerId, entityId],
          );
        }
        await client.query(
          `UPDATE public.automation_event_outbox SET status='completed',dispatched_at=now(),last_error=NULL
            WHERE tenant_id=$1::uuid AND entity_id=$2::uuid AND event_type IN ('contact.created','contact.updated') AND status='pending'`,
          [dealerId, contact.id],
        );

        const eventId = randomUUID();
        const occurredAt = new Date().toISOString();
        const entityType = eventType.startsWith("contact.") ? "contact" : "message";
        const event = {
          schemaVersion: 1,
          eventId,
          tenantId: dealerId,
          type: eventType,
          occurredAt,
          origin: "system",
          actor: { type: "user", id: user.id },
          entity: { type: entityType, id: entityId },
          payload,
        };
        const startNodeId = automationRunStartNode(definition, eventType);
        if (!startNodeId)
          return { kind: "trigger" as const, triggerType: trigger.config.eventType };

        await client.query(
          `INSERT INTO public.automation_event_outbox (id,tenant_id,schema_version,event_type,occurred_at,origin,actor_type,actor_id,entity_type,entity_id,payload,status,dispatched_at)
           VALUES ($1::uuid,$2::uuid,1,$3,$4::timestamptz,'system','user',$5,$6,$7::uuid,$8::jsonb,'completed',now())`,
          [
            eventId,
            dealerId,
            eventType,
            occurredAt,
            user.id,
            entityType,
            entityId,
            JSON.stringify(payload),
          ],
        );
        const run = (
          await client.query<{ id: string; status: string; generation: number }>(
            `INSERT INTO public.automation_runs (tenant_id,workflow_id,event_id,generation,workflow_revision,event_type,event_snapshot,workflow_snapshot,current_node_id,replay_request_key)
           VALUES ($1::uuid,$2::uuid,$3::uuid,1,$4,$5,$6::jsonb,$7::jsonb,$8::uuid,$9::uuid)
           RETURNING id::text AS id,status,generation`,
            [
              dealerId,
              workflowId,
              eventId,
              workflow.draft_revision,
              eventType,
              JSON.stringify(event),
              JSON.stringify(definition),
              startNodeId,
              requestKey,
            ],
          )
        ).rows[0]!;
        return { kind: "created" as const, run, contactName: "QA Automatizaciones local" };
      });

      if (result.kind === "missing") {
        response.status(404).json({ error: "No encontramos esta automatización." });
        return;
      }
      if (result.kind === "migrationBlocked") {
        response.status(409).json({
          error: "El administrador debe validar y activar esta revisión QA antes de ejecutarla.",
        });
        return;
      }
      if (result.kind === "invalid") {
        response.status(409).json({
          error: "Guarda y corrige el borrador antes de probarlo.",
          validationIssues: result.issues,
        });
        return;
      }
      if (result.kind === "trigger") {
        response.status(409).json({
          error: `El evento debe coincidir con el trigger del borrador (${result.triggerType ?? "sin trigger"}).`,
          triggerType: result.triggerType,
        });
        return;
      }
      if (result.kind === "unsupported") {
        response.status(400).json({
          error: `El nodo ${result.nodeType} todavía no está habilitado en las pruebas locales.`,
        });
        return;
      }
      if (result.kind === "ai") {
        response
          .status(400)
          .json({ error: "La clasificación con IA no se ejecuta desde la prueba local." });
        return;
      }
      if (result.kind === "provider") {
        response.status(400).json({
          error:
            "El envío sólo se admite con el trigger de mensaje entrante y el outbox local activo.",
        });
        return;
      }
      response
        .status(result.kind === "existing" ? 200 : 202)
        .json({ run: result.run, fixture: { contactName: result.contactName } });
    } catch {
      if (!response.headersSent)
        response.status(500).json({ error: "No pudimos iniciar la prueba local." });
    }
  }

  async retryAutomationDelivery(request: Request, response: Response): Promise<void> {
    try {
      if (!this.localOutboxEnabled) {
        response
          .status(404)
          .json({ error: "La recuperación local no está disponible en este entorno." });
        return;
      }
      const user = await dealerUser(this.pool, request, response);
      if (!user) return;
      const body = asRecord(request.body) ?? {};
      const dealerId = typeof body.dealerId === "string" ? body.dealerId : "";
      const deliveryId =
        typeof request.params.deliveryId === "string" ? request.params.deliveryId : "";
      if (!UUID.test(deliveryId) || !(await isMember(this.pool, user.id, dealerId))) {
        response.status(403).json({ error: "No tienes acceso a esta entrega." });
        return;
      }
      const result = await withTenant(this.pool, dealerId, async (client) => {
        const delivery = (
          await client.query<{ id: string; status: string; attempts: number }>(
            `SELECT id::text AS id,status,attempts FROM public.automation_message_deliveries WHERE tenant_id=$1::uuid AND id=$2::uuid FOR UPDATE`,
            [dealerId, deliveryId],
          )
        ).rows[0];
        if (!delivery) return { kind: "missing" as const };
        if (!["failed", "uncertain"].includes(delivery.status))
          return { kind: "state" as const, status: delivery.status };
        if (delivery.attempts >= 5) return { kind: "limit" as const, attempts: delivery.attempts };
        const queued = (
          await client.query(
            `UPDATE public.automation_message_deliveries
              SET status='pending',available_at=now(),lock_token=NULL,locked_at=NULL,provider_message_id=NULL,
                  provider_status=NULL,provider_status_at=NULL,last_error=NULL,updated_at=now()
            WHERE tenant_id=$1::uuid AND id=$2::uuid RETURNING id::text AS id,status,attempts`,
            [dealerId, deliveryId],
          )
        ).rows[0];
        return { kind: "queued" as const, delivery: queued };
      });
      if (result.kind === "missing") {
        response.status(404).json({ error: "No encontramos esta entrega." });
        return;
      }
      if (result.kind === "limit") {
        response.status(409).json({
          error: "La entrega alcanzó el máximo de cinco intentos.",
          attempts: result.attempts,
        });
        return;
      }
      if (result.kind === "state") {
        response.status(409).json({
          error: "Solo se pueden reintentar entregas fallidas o inciertas.",
          status: result.status,
        });
        return;
      }
      response.status(202).json({ delivery: result.delivery });
    } catch {
      if (!response.headersSent)
        response.status(500).json({ error: "No pudimos poner la entrega local en cola." });
    }
  }

  async resolveAutomationDelivery(request: Request, response: Response): Promise<void> {
    try {
      if (!this.localOutboxEnabled) {
        response
          .status(404)
          .json({ error: "La resolución local no está disponible en este entorno." });
        return;
      }
      const user = await dealerUser(this.pool, request, response);
      if (!user) return;
      const body = asRecord(request.body) ?? {};
      const dealerId = typeof body.dealerId === "string" ? body.dealerId : "";
      const deliveryId =
        typeof request.params.deliveryId === "string" ? request.params.deliveryId : "";
      if (
        body.resolution !== "close_failed" ||
        !UUID.test(deliveryId) ||
        !(await isMember(this.pool, user.id, dealerId))
      ) {
        response
          .status(403)
          .json({ error: "La entrega, el dealer o la resolución no son válidos." });
        return;
      }
      const delivery = await withTenant(
        this.pool,
        dealerId,
        async (client) =>
          (
            await client.query(
              `UPDATE public.automation_message_deliveries
            SET status='failed',provider_status='local_closed_unconfirmed',provider_status_at=now(),last_error='Cerrada manualmente como no entregada en el outbox local.',
                lock_token=NULL,locked_at=NULL,updated_at=now()
          WHERE tenant_id=$1::uuid AND id=$2::uuid AND status='uncertain'
          RETURNING id::text AS id,status,attempts,provider_status AS "providerStatus",last_error AS "lastError",updated_at AS "updatedAt"`,
              [dealerId, deliveryId],
            )
          ).rows[0],
      );
      if (!delivery) {
        response.status(409).json({ error: "Solo se pueden cerrar entregas inciertas." });
        return;
      }
      response.json({ delivery });
    } catch {
      if (!response.headersSent)
        response.status(500).json({ error: "No pudimos cerrar la entrega incierta." });
    }
  }

  async createAutomationRunsByRunIdCancel(request: Request, response: Response): Promise<void> {
    try {
      const user = await dealerUser(this.pool, request, response);
      if (!user) return;
      const body = asRecord(request.body) ?? {};
      const dealerId = typeof body.dealerId === "string" ? body.dealerId : "";
      const runId = typeof request.params.runId === "string" ? request.params.runId : "";
      if (!UUID.test(runId) || !(await isMember(this.pool, user.id, dealerId))) {
        response.status(403).json({ error: "No tienes acceso a esta ejecución." });
        return;
      }
      const run = await withTenant(this.pool, dealerId, async (client) => {
        const changed = await client.query(
          `UPDATE public.automation_runs SET status='cancelled',lock_token=NULL,locked_at=NULL,last_error=NULL,finished_at=now(),updated_at=now()
            WHERE tenant_id=$1::uuid AND id=$2::uuid AND status IN ('queued','running','waiting') RETURNING id::text AS id,status`,
          [dealerId, runId],
        );
        if (changed.rowCount) {
          await client.query(
            "UPDATE public.automation_run_steps SET status='cancelled',finished_at=now() WHERE tenant_id=$1::uuid AND run_id=$2::uuid AND status='running'",
            [dealerId, runId],
          );
          return changed.rows[0];
        }
        return (
          await client.query(
            "SELECT id::text AS id,status FROM public.automation_runs WHERE tenant_id=$1::uuid AND id=$2::uuid",
            [dealerId, runId],
          )
        ).rows[0];
      });
      if (!run) {
        response.status(404).json({ error: "No encontramos esta ejecución." });
        return;
      }
      if (run.status !== "cancelled") {
        response.status(409).json({
          error: "Solo se pueden cancelar ejecuciones en cola, espera o procesamiento.",
          status: run.status,
        });
        return;
      }
      response.json({ run });
    } catch {
      if (!response.headersSent)
        response.status(500).json({ error: "No pudimos cancelar la ejecución." });
    }
  }

  async createAutomationRunsByRunIdRetry(request: Request, response: Response): Promise<void> {
    try {
      const user = await dealerUser(this.pool, request, response);
      if (!user) return;
      const body = asRecord(request.body) ?? {};
      const dealerId = typeof body.dealerId === "string" ? body.dealerId : "";
      const runId = typeof request.params.runId === "string" ? request.params.runId : "";
      if (!UUID.test(runId) || !(await isMember(this.pool, user.id, dealerId))) {
        response.status(403).json({ error: "No tienes acceso a esta ejecución." });
        return;
      }
      const run = await withTenant(
        this.pool,
        dealerId,
        async (client) =>
          (
            await client.query(
              `UPDATE public.automation_runs SET status='queued',attempts=0,available_at=now(),lock_token=NULL,locked_at=NULL,last_error=NULL,
             finished_at=NULL,updated_at=now() WHERE tenant_id=$1::uuid AND id=$2::uuid AND status IN ('failed','dead_letter')
          RETURNING id::text AS id,status,generation`,
              [dealerId, runId],
            )
          ).rows[0] ??
          (
            await client.query(
              "SELECT id::text AS id,status,generation FROM public.automation_runs WHERE tenant_id=$1::uuid AND id=$2::uuid",
              [dealerId, runId],
            )
          ).rows[0],
      );
      if (!run) {
        response.status(404).json({ error: "No encontramos esta ejecución." });
        return;
      }
      if (run.status !== "queued") {
        response.status(409).json({
          error: "Solo se pueden reintentar ejecuciones fallidas o en dead-letter.",
          status: run.status,
        });
        return;
      }
      response.json({ run });
    } catch {
      if (!response.headersSent)
        response.status(500).json({ error: "No pudimos reintentar la ejecución." });
    }
  }

  async createAutomationRunsByRunIdReplay(request: Request, response: Response): Promise<void> {
    try {
      const user = await dealerUser(this.pool, request, response);
      if (!user) return;
      const body = asRecord(request.body) ?? {};
      const dealerId = typeof body.dealerId === "string" ? body.dealerId : "";
      const runId = typeof request.params.runId === "string" ? request.params.runId : "";
      const requestKey = typeof body.requestKey === "string" ? body.requestKey : "";
      if (
        !UUID.test(runId) ||
        !UUID.test(requestKey) ||
        !(await isMember(this.pool, user.id, dealerId))
      ) {
        response
          .status(403)
          .json({ error: "La ejecución, clave de replay o dealer no son válidos." });
        return;
      }
      const replay = await withTenant(this.pool, dealerId, async (client) => {
        const source = (
          await client.query<
            WorkflowRow & {
              tenant_id: string;
              workflow_id: string;
              event_id: string;
              generation: number;
              workflow_revision: number;
              event_type: string;
              event_snapshot: unknown;
              workflow_snapshot: unknown;
            }
          >(
            `SELECT r.*,w.name FROM public.automation_runs r JOIN public.automation_workflows w ON w.tenant_id=r.tenant_id AND w.id=r.workflow_id
            WHERE r.tenant_id=$1::uuid AND r.id=$2::uuid FOR UPDATE OF r`,
            [dealerId, runId],
          )
        ).rows[0];
        if (!source) return undefined;
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
          `${dealerId}:${source.workflow_id}:${source.event_id}`,
        ]);
        const nodeId = automationRunStartNode(
          source.workflow_snapshot as AutomationWorkflowDefinition,
          source.event_type,
        );
        if (!nodeId)
          throw new Error("La ejecución de origen no tiene un trigger compatible para replay.");
        const inserted = (
          await client.query(
            `INSERT INTO public.automation_runs (tenant_id,workflow_id,event_id,generation,workflow_revision,event_type,event_snapshot,workflow_snapshot,current_node_id,replay_of_run_id,replay_request_key)
           SELECT $1::uuid,$2::uuid,$3::uuid,COALESCE(MAX(generation),0)+1,$4,$5,$6::jsonb,$7::jsonb,$8::uuid,$9::uuid,$10::uuid
             FROM public.automation_runs WHERE tenant_id=$1::uuid AND workflow_id=$2::uuid AND event_id=$3::uuid
           ON CONFLICT (tenant_id,replay_request_key) WHERE replay_request_key IS NOT NULL DO NOTHING
           RETURNING id::text AS id,status,generation`,
            [
              dealerId,
              source.workflow_id,
              source.event_id,
              source.workflow_revision,
              source.event_type,
              JSON.stringify(source.event_snapshot),
              JSON.stringify(source.workflow_snapshot),
              nodeId,
              runId,
              requestKey,
            ],
          )
        ).rows[0];
        if (inserted) return inserted;
        return (
          await client.query(
            "SELECT id::text AS id,status,generation FROM public.automation_runs WHERE tenant_id=$1::uuid AND replay_request_key=$2::uuid",
            [dealerId, requestKey],
          )
        ).rows[0];
      });
      if (!replay) {
        response.status(404).json({ error: "No encontramos la ejecución de origen." });
        return;
      }
      response.status(201).json({ run: replay });
    } catch {
      if (!response.headersSent)
        response.status(500).json({ error: "No pudimos reproducir la ejecución." });
    }
  }
}
