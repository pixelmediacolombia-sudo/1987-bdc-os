import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { once } from "node:events";
import express from "express";
import type { Pool } from "pg";
import type { Request, Response } from "express";
import { AutomationWorkflowsController } from "./controllers/automation-workflows.controller";
import { createAutomationWorkflowsRouter } from "./automation-workflows.routes";

const USER_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const DEALER_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

function validDefinition() {
  const triggerId = randomUUID();
  const endId = randomUUID();
  return {
    schemaVersion: 1,
    name: "Seguimiento de contacto nuevo",
    nodes: [
      { id: triggerId, type: "trigger.event", position: { x: 80, y: 100 }, config: { eventType: "contact.created" } },
      { id: endId, type: "flow.end", position: { x: 360, y: 100 }, config: { outcome: "complete" } },
    ],
    edges: [{ id: randomUUID(), source: triggerId, sourcePort: "next", target: endId, targetPort: "in" }],
  };
}

function harness(options: { member?: boolean; generated?: unknown; enabled?: boolean; provider?: boolean; failProvider?: boolean } = {}) {
  let generateCalls = 0;
  let writes = 0;
  const member = options.member ?? true;
  const pool = {
    query: async () => ({ rows: [{ id: USER_ID, email: "qa@example.test", display_name: "QA", account_type: "user" }], rowCount: 1 }),
    connect: async () => ({
      query: async (sql: string) => {
        if (/INSERT|UPDATE|DELETE/i.test(sql)) writes += 1;
        if (/user_tenant_memberships/.test(sql)) return { rows: [], rowCount: member ? 1 : 0 };
        if (/FROM public\.tenants/.test(sql)) return { rows: [], rowCount: 1 };
        return { rows: [], rowCount: null };
      },
      release: () => undefined,
    }),
  } as unknown as Pool;
  const provider = options.provider === false ? undefined : {
    generate: async (prompt: string) => {
      generateCalls += 1;
      assert.equal(prompt, "Create a simple follow-up workflow");
      if (options.failProvider) throw new Error("private simulated provider details");
      return options.generated ?? { definition: validDefinition() };
    },
  };
  const controller = new AutomationWorkflowsController(pool, false, false, false, undefined, options.enabled ?? true, provider);
  const responseState: { statusCode: number; body?: unknown } = { statusCode: 200 };
  const response = {
    headersSent: false,
    status(code: number) { responseState.statusCode = code; return this; },
    json(body: unknown) { responseState.body = body; return this; },
  } as unknown as Response;
  const request = {
    headers: { cookie: "bdc_os_session=test-session" },
    body: { dealerId: DEALER_ID, prompt: "  Create a simple follow-up workflow  ", confirmExternalProcessing: true },
  } as unknown as Request;
  return { controller, request, response, responseState, calls: () => generateCalls, writes: () => writes, pool, provider };
}
function responseForTest() {
  const state: { statusCode: number; body?: unknown } = { statusCode: 200 };
  const response = {
    headersSent: false,
    status(code: number) { state.statusCode = code; return this; },
    json(body: unknown) { state.body = body; return this; },
  } as unknown as Response;
  return { state, response };
}

test("returns a validated proposal from a simulated provider without persisting or publishing it", async () => {
  const h = harness();
  await h.controller.generateAutomationWorkflow(h.request, h.response);
  assert.equal(h.responseState.statusCode, 200);
  assert.equal((h.responseState.body as { definition: { schemaVersion: number } }).definition.schemaVersion, 1);
  assert.equal(h.calls(), 1);
  assert.equal(h.writes(), 0);
});

test("returns provider clarification without persisting a workflow", async () => {
  const h = harness({ generated: { clarification: "¿Qué evento debe iniciar el seguimiento?" } });
  await h.controller.generateAutomationWorkflow(h.request, h.response);
  assert.equal(h.responseState.statusCode, 200);
  assert.deepEqual(h.responseState.body, { clarification: "¿Qué evento debe iniciar el seguimiento?" });
  assert.equal(h.writes(), 0);
});

test("rejects an invalid DSL graph from the provider", async () => {
  const h = harness({ generated: { definition: { schemaVersion: 1, name: "Inválido", nodes: [{ id: randomUUID(), type: "unknown.node", position: { x: 0, y: 0 }, config: {} }], edges: [] } } });
  await h.controller.generateAutomationWorkflow(h.request, h.response);
  assert.equal(h.responseState.statusCode, 422);
  assert.match((h.responseState.body as { error: string }).error, /DSL/);
  assert.equal(h.writes(), 0);
});

test("rejects provider graphs above the bounded node count", async () => {
  const definition = validDefinition();
  definition.nodes = Array.from({ length: 101 }, () => ({ ...definition.nodes[0]!, id: randomUUID() }));
  const h = harness({ generated: { definition } });
  await h.controller.generateAutomationWorkflow(h.request, h.response);
  assert.equal(h.responseState.statusCode, 422);
  assert.match((h.responseState.body as { error: string }).error, /límites/);
  assert.equal(h.writes(), 0);
});

test("rejects a non-member dealer before calling the provider", async () => {
  const h = harness({ member: false });
  await h.controller.generateAutomationWorkflow(h.request, h.response);
  assert.equal(h.responseState.statusCode, 403);
  assert.equal(h.calls(), 0);
  assert.equal(h.writes(), 0);
});

test("requires confirmation and enforces the per-user dealer generation limit", async () => {
  const h = harness();
  (h.request.body as Record<string, unknown>).confirmExternalProcessing = false;
  await h.controller.generateAutomationWorkflow(h.request, h.response);
  assert.equal(h.responseState.statusCode, 400);
  assert.equal(h.calls(), 0);
  (h.request.body as Record<string, unknown>).confirmExternalProcessing = true;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const request = { ...h.request, body: { ...(h.request.body as object) } } as Request;
    const { state, response } = responseForTest();
    await h.controller.generateAutomationWorkflow(request, response);
    assert.equal(state.statusCode, 200);
  }
  const { state, response } = responseForTest();
  await h.controller.generateAutomationWorkflow({ ...h.request, body: { ...(h.request.body as object) } } as Request, response);
  assert.equal(state.statusCode, 429);
  assert.equal(h.calls(), 5);
  assert.equal(h.writes(), 0);
});

test("registers the HTTP generation route and returns a simulated provider proposal", async () => {
  const h = harness();
  const app = express();
  app.use(express.json());
  app.use("/auth", createAutomationWorkflowsRouter(h.pool, false, false, false, undefined, true, h.provider));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  try {
    const response = await fetch(`http://127.0.0.1:${address.port}/auth/automation/workflows/generate`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: "bdc_os_session=test-session" },
      body: JSON.stringify(h.request.body),
    });
    assert.equal(response.status, 200);
    const payload = await response.json() as { definition: { schemaVersion: number } };
    assert.equal(payload.definition.schemaVersion, 1);
    assert.equal(h.calls(), 1);
    assert.equal(h.writes(), 0);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("does not call the provider when AI generation is disabled or unavailable", async () => {
  for (const options of [{ enabled: false }, { provider: false }]) {
    const h = harness(options);
    await h.controller.generateAutomationWorkflow(h.request, h.response);
    assert.equal(h.responseState.statusCode, 503);
    assert.equal(h.calls(), 0);
    assert.equal(h.writes(), 0);
  }
});

test("rejects prompts outside the allowed length before calling the provider", async () => {
  for (const prompt of ["too short", "x".repeat(2001)]) {
    const h = harness();
    const request = { ...h.request, body: { ...(h.request.body as Record<string, unknown>), prompt } } as Request;
    const { state, response } = responseForTest();
    await h.controller.generateAutomationWorkflow(request, response);
    assert.equal(state.statusCode, 400);
    assert.equal(h.calls(), 0);
    assert.equal(h.writes(), 0);
  }
});

test("returns a safe gateway error for malformed provider output or a provider failure", async () => {
  const malformed = harness({ generated: { text: "not a workflow" } });
  await malformed.controller.generateAutomationWorkflow(malformed.request, malformed.response);
  assert.equal(malformed.responseState.statusCode, 502);
  assert.match((malformed.responseState.body as { error: string }).error, /definición.*válida/i);
  assert.equal(malformed.writes(), 0);

  const failed = harness({ failProvider: true });
  await failed.controller.generateAutomationWorkflow(failed.request, failed.response);
  assert.equal(failed.responseState.statusCode, 502);
  const message = (failed.responseState.body as { error: string }).error;
  assert.match(message, /No pudimos generar/);
  assert.doesNotMatch(message, /private simulated provider details/);
  assert.equal(failed.writes(), 0);
});