import assert from "node:assert/strict";
import test from "node:test";
import {
  automationMessageDeliveryRetryDelaySeconds,
  automationMessageDeliverySuppressionReason,
} from "./automation-message-delivery.worker";

const delivery = {
  channel: "messenger",
  source_message_id: "source-message",
} as Parameters<typeof automationMessageDeliverySuppressionReason>[0];

function context(
  overrides: Partial<
    NonNullable<Parameters<typeof automationMessageDeliverySuppressionReason>[1]>
  > = {},
) {
  return {
    conversation_state: "open",
    conversation_channel: "messenger",
    consent_state: "granted",
    provider_contact_id: "psid-customer-1",
    source_created_at: new Date(),
    source_content: "Quiero más información",
    newer_inbound: false,
    human_outbound: false,
    ...overrides,
  };
}

test("allows a current, consented message in the matching Meta conversation", () => {
  assert.equal(automationMessageDeliverySuppressionReason(delivery, context()), undefined);
});

test("suppresses a delivery when the source message is no longer current", () => {
  assert.equal(
    automationMessageDeliverySuppressionReason(delivery, context({ newer_inbound: true })),
    "client_replied_after_trigger",
  );
});

test("suppresses an automatic reply after a human response was sent", () => {
  assert.equal(
    automationMessageDeliverySuppressionReason(delivery, context({ human_outbound: true })),
    "human_took_over",
  );
});

test("suppresses opt-outs, missing consent, expired windows and unavailable provider IDs", () => {
  assert.equal(
    automationMessageDeliverySuppressionReason(delivery, context({ source_content: "STOP" })),
    "opt_out",
  );
  assert.equal(
    automationMessageDeliverySuppressionReason(delivery, context({ consent_state: "unknown" })),
    "consent_not_granted",
  );
  assert.equal(
    automationMessageDeliverySuppressionReason(
      delivery,
      context({ source_created_at: new Date(Date.now() - 25 * 60 * 60 * 1000) }),
    ),
    "messaging_window_expired",
  );
  assert.equal(
    automationMessageDeliverySuppressionReason(delivery, context({ provider_contact_id: null })),
    "provider_contact_id_unavailable",
  );
});

test("suppresses a pending delivery after dealer opt-out or human takeover", () => {
  assert.equal(
    automationMessageDeliverySuppressionReason(delivery, context({ consent_state: "denied" })),
    "consent_not_granted",
  );
  assert.equal(
    automationMessageDeliverySuppressionReason(delivery, context({ conversation_state: "paused" })),
    "conversation_closed",
  );
});

test("suppresses closed conversations and changed channels", () => {
  assert.equal(
    automationMessageDeliverySuppressionReason(delivery, context({ conversation_state: "closed" })),
    "conversation_closed",
  );
  assert.equal(
    automationMessageDeliverySuppressionReason(
      delivery,
      context({ conversation_channel: "whatsapp" }),
    ),
    "channel_changed",
  );
});

test("backs off transient delivery retries exponentially and respects longer provider delays", () => {
  assert.equal(automationMessageDeliveryRetryDelaySeconds(1), 15);
  assert.equal(automationMessageDeliveryRetryDelaySeconds(2), 30);
  assert.equal(automationMessageDeliveryRetryDelaySeconds(3), 60);
  assert.equal(automationMessageDeliveryRetryDelaySeconds(2, 45), 45);
  assert.equal(automationMessageDeliveryRetryDelaySeconds(2, 1200), 900);
});

test("QA migrations never deliver customer messages", () => {
  assert.equal(
    automationMessageDeliverySuppressionReason(delivery, context({ qa_migration: true })),
    "qa_migration_no_external_delivery",
  );
});
