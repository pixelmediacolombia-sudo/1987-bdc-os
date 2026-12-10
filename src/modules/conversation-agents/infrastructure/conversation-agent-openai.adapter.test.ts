import assert from "node:assert/strict";
import { test } from "node:test";
import { ConversationAgentOpenAiAdapter, type ConversationAgentDraftInput } from "./conversation-agent-openai.adapter";

test("builds a reviewed reply draft using synthetic context and the selected OpenAI model", async () => {
  const originalFetch = globalThis.fetch;
  let captured: { url: string; init?: RequestInit } | undefined;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    captured = { url: String(input), init };
    return new Response(JSON.stringify({ choices: [{ message: { content: "Hola, con gusto te ayudamos. ¿Qué horario te funciona?" } }] }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const input: ConversationAgentDraftInput = {
    instructions: "Usa tono amable y pregunta por disponibilidad.",
    knowledgeBase: "Horario: lunes a sábado.",
    dealerName: "Dealer de prueba",
    sofiaPolicy: { downPaymentRanges: { suv: { min: 4321 } } },
    sofiaLeadLevel: "B",
    transcript: [{ direction: "inbound", senderType: "client", content: "¿Puedo ir mañana?", createdAt: "2026-12-03T12:00:00.000Z" }],
    activeFacts: { purchase_timeline: "esta semana" },
    objectives: [{ objectiveType: "purchase_timeline", asked: true, answered: true, skipped: false }],
  };
  try {
    const adapter = new ConversationAgentOpenAiAdapter("https://api.openai.com/v1", "test-key", 1000);
    const result = await adapter.generate("gpt-6-luna", input);
    assert.equal(result, "Hola, con gusto te ayudamos. ¿Qué horario te funciona?");
    assert.equal(captured?.url, "https://api.openai.com/v1/chat/completions");
    assert.equal((captured?.init?.headers as Record<string, string>).Authorization, "Bearer test-key");
    const request = JSON.parse(String(captured?.init?.body)) as { model: string; messages: Array<{ role: string; content: string }> };
    assert.equal(request.model, "gpt-6-luna");
    assert.match(request.messages[0]?.content ?? "", /tiene prioridad sobre las instrucciones y la base de conocimiento/i);
    assert.match(request.messages[0]?.content ?? "", /no inventes un umbral ni uses valores predeterminados/i);
    assert.match(request.messages[0]?.content ?? "", /Dealer de prueba/);
    assert.match(request.messages[0]?.content ?? "", /4321/);
    assert.match(request.messages[0]?.content ?? "", /Nivel de lead calculado por Sofia: B/);
    assert.match(request.messages[1]?.content ?? "", /esta semana/);
    assert.match(request.messages[1]?.content ?? "", /¿Puedo ir mañana\?/);
  } finally { globalThis.fetch = originalFetch; }
});
