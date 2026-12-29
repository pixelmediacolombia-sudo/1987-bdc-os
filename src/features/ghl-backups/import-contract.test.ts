import assert from "node:assert/strict";
import test from "node:test";
import { qaImportBundle } from "./qa-import-bundle";
import { planImport } from "./import-contract";
import { qaBundle } from "./qa-bundle";

const dealer = "240cfecd-e850-47e6-b426-c15910375bb9",
  owners = { "qa.meta.gestor@hgs.test": "manager-id", "qa.meta.asesor@hgs.test": "advisor-id" };
test("import plan distinguishes operational, metadata, user mapping and inert inventory; preserves original text", () => {
  const bundle = qaImportBundle(dealer),
    before = JSON.stringify(bundle),
    plan = planImport(bundle, owners);
  assert.equal(plan.canImport, true);
  assert.equal(plan.warnings.length, 0);
  assert.equal(plan.collections.find((c) => c.kind === "workflows")?.action, "inventory");
  assert.equal(plan.collections.find((c) => c.kind === "users")?.action, "map");
  assert.equal(JSON.stringify(bundle), before);
});
test("G01 inventory does not silently invent appointment duration or assignees", () => {
  const plan = planImport(qaBundle(dealer), owners);
  assert.equal(plan.canImport, false);
  assert.ok(plan.errors.some((e) => e.kind === "appointments"));
  assert.ok(plan.warnings.some((e) => e.code === "capture_date"));
});
test("rejects unknown owners, foreign/mismatched references, ambiguous consent and incomplete coverage", () => {
  const cases = [
    (b: any) => {
      b.collections.users.records[0].data.email = "foreign@example.test";
    },
    (b: any) => {
      b.collections.messages.records[0].data.contactId = "foreign";
    },
    (b: any) => {
      b.collections.consents.records.push({ ...b.collections.consents.records[0], id: "other" });
    },
    (b: any) => {
      b.collections.pages.status = "partial";
    },
    (b: any) => {
      b.collections.appointments.records[0].data.endsAt = "invalid";
    },
    (b: any) => {
      b.collections.contacts.records[0].data.createdAt = "2026-12-29";
    },
    (b: any) => {
      b.collections.messages.records[0].data.status = "queued";
    },
  ];
  for (const mutate of cases) {
    const bundle = qaImportBundle(dealer);
    mutate(bundle);
    assert.equal(planImport(bundle, owners).canImport, false);
  }
});
