import assert from "node:assert/strict";
import test from "node:test";
import { OpenAICompatibleConversationalModel } from "./openai-compatible-conversational-model.adapter";

function adapter() {
  return new OpenAICompatibleConversationalModel(
    "https://api.openai.com/v1",
    "test-key",
    "gpt-6-luna",
    "gpt-6-luna",
  );
}

test("uses an expanded completion budget for complex workflow proposals", async () => {
  const originalFetch = globalThis.fetch;
  let requestBody: Record<string, unknown> | undefined;
  globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
    requestBody = JSON.parse(String(args[1]?.body)) as Record<string, unknown>;
    return new Response(
      JSON.stringify({
        choices: [{ finish_reason: "stop", message: { content: '{"definition":{}}' } }],
      }),
      {
        status: 200,
        headers: { "content-type": "application/json" },
      },
    );
  }) as typeof fetch;
  try {
    await adapter().generateAutomationWorkflow("Build a branched test workflow");
    assert.equal(requestBody?.max_completion_tokens, 12_000);
    const messages = requestBody?.messages as Array<{ role: string; content: string }> | undefined;
    const systemPrompt = messages?.find((message) => message.role === "system")?.content ?? "";
    assert.match(systemPrompt, /multi-clause object \{conditions:/);
    assert.match(systemPrompt, /combinator:'and'\|'or'/);
    assert.match(systemPrompt, /sourcePort true and one with sourcePort false/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("preserves safe completion metadata when the provider returns no content", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        choices: [{ finish_reason: "length", message: { content: null } }],
        usage: {
          completion_tokens: 12_000,
          completion_tokens_details: { reasoning_tokens: 11_500 },
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )) as typeof fetch;
  try {
    await assert.rejects(
      adapter().generateAutomationWorkflow("Build a branched test workflow"),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        const responseDiagnostics = (
          error as Error & { responseDiagnostics?: Record<string, unknown> }
        ).responseDiagnostics;
        assert.deepEqual(responseDiagnostics, {
          choiceCount: 1,
          finishReason: "length",
          refusalPresent: false,
          completionTokens: 12_000,
          reasoningTokens: 11_500,
        });
        return true;
      },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});
