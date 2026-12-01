import assert from "node:assert/strict";
import test from "node:test";
import { LocalAutomationMessageOutboxProvider } from "@/modules/automations/infrastructure/local-automation-message-outbox.provider";

test("local automation outbox acknowledges a database-only delivery", async () => {
  const provider = new LocalAutomationMessageOutboxProvider();
  const result = await provider.send({} as never);

  assert.match(result.providerMessageId, /^local-outbox:[0-9a-f-]{36}$/i);
  assert.equal(result.providerStatus, "local_recorded");
});
