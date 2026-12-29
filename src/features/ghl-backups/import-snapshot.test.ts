import assert from "node:assert/strict";
import test from "node:test";
import { matchesImportSnapshot } from "./import-snapshot";

const stored = { id: "old-message", content: "Original", status: "received" };
const current = {
  ...stored,
  provider_account_id: null,
  provider_message_id: null,
  provider_recipient_id: null,
  provider_attachments: [],
  delivery_status: null,
  delivery_at: null,
  delivery_error_code: null,
  delivery_source: null,
};
test("legacy import snapshots accept only the new columns at their defaults", () => {
  assert.equal(matchesImportSnapshot("messages", current, stored), true);
  assert.equal(matchesImportSnapshot("messages", stored, stored), true);
  assert.equal(matchesImportSnapshot("messages", current, current), true);
  assert.equal(
    matchesImportSnapshot("messages", { ...current, content: "Changed" }, stored),
    false,
  );
});
test("delivery or media activity still protects an imported row from rollback", () => {
  for (const delta of [
    { delivery_status: "read" },
    { provider_attachments: [{ kind: "image" }] },
    { provider_account_id: "asset" },
    { provider_message_id: "mid" },
    { provider_recipient_id: "buyer" },
    { delivery_at: "2026-12-29T12:00:00Z" },
    { delivery_error_code: "131047" },
    { delivery_source: "meta_webhook" },
  ]) {
    assert.equal(matchesImportSnapshot("messages", { ...current, ...delta }, stored), false);
  }
});
test("compatibility never discards a field recorded by the original snapshot", () => {
  assert.equal(
    matchesImportSnapshot(
      "messages",
      { ...current, delivery_status: null },
      { ...current, delivery_status: "read" },
    ),
    false,
  );
  assert.equal(matchesImportSnapshot("contacts", current, stored), false);
});
