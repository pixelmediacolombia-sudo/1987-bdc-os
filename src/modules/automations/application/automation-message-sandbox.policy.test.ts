import assert from "node:assert/strict";
import test from "node:test";
import { isAutomationMessageSandboxEnabled } from "@/modules/automations/application/automation-message-sandbox.policy";

test("keeps the automation message sandbox disabled in production even when requested", () => {
  assert.equal(isAutomationMessageSandboxEnabled("production", true), false);
});

test("enables the automation message sandbox only when explicitly requested outside production", () => {
  assert.equal(isAutomationMessageSandboxEnabled("development", true), true);
  assert.equal(isAutomationMessageSandboxEnabled("test", true), true);
  assert.equal(isAutomationMessageSandboxEnabled("development", false), false);
});
