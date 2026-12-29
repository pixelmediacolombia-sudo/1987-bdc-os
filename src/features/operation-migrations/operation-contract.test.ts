import { operationChecks } from "./operation-comparison";
import test from "node:test";
import assert from "node:assert/strict";
import { parseOperations, planOperations, checksum } from "./operation-contract";
import { operationQa } from "./operation-qa";

const tenant = "240cfecd-e850-47e6-b426-c15910375bb9",
  owners = { "qa.meta.asesor@hgs.test": "advisor-id" },
  stages = ["new", "working", "closing", "won", "lost"];
const plan = (change: (b: ReturnType<typeof operationQa>) => void = () => {}) => {
  const b = operationQa(tenant);
  change(b);
  return planOperations(parseOperations(b, tenant), owners, stages);
};
test("complete synthetic inventory retains all native operational states and source mappings", () => {
  const p = plan();
  assert.equal(p.canImport, true);
  assert.deepEqual(
    p.counts.map((c) => c.count),
    [1, 5, 5, 4],
  );
  assert.equal(p.externalActions, 0);
  assert.equal(p.owners[0]!.destinationId, "advisor-id");
});
test("real source and another dealer are rejected before planning", () => {
  assert.throws(() => parseOperations({ ...operationQa(tenant), kind: "real" }, tenant));
  assert.throws(() => parseOperations(operationQa(tenant), "other"));
  assert.throws(() => parseOperations({ ...operationQa(tenant), locationId: "real-ghl" }, tenant));
});
test("duplicate source identities and unsupported fields cannot silently disappear", () => {
  const b = operationQa(tenant);
  b.records.contacts.push(b.records.contacts[0]!);
  assert.throws(() => parseOperations(b, tenant));
  assert.equal(plan((b) => (b.records.tasks[0]!.data.unsupported = "x")).canImport, false);
});
test("timestamps require timezone and source chronology", () => {
  assert.equal(plan((b) => (b.records.tasks[0]!.data.dueAt = "2026-12-30T10:00")).canImport, false);
  assert.equal(
    plan((b) => (b.records.contacts[0]!.data.updatedAt = "2026-12-28T10:00:00Z")).canImport,
    false,
  );
});
test("source owners and stages require existing dealer destinations", () => {
  assert.equal(plan((b) => (b.users[0]!.email = "missing@example.test")).canImport, false);
  assert.equal(plan((b) => (b.stages[0]!.targetKey = "invented")).canImport, false);
});
test("tasks and appointments cannot cross contact ownership", () => {
  assert.equal(plan((b) => (b.records.tasks[0]!.data.contactId = "missing")).canImport, false);
  assert.equal(plan((b) => (b.records.appointments[0]!.data.ownerId = "missing")).canImport, false);
});
test("reschedule changes one appointment identity and final history agrees with current schedule", () => {
  assert.equal(
    plan((b) => (b.records.appointments[0]!.data.startsAt = "2026-12-31T10:00:00-05:00")).canImport,
    false,
  );
  assert.equal(plan().canImport, true);
});
test("cancelled visits cannot manufacture arrival or sales", () => {
  assert.equal(
    plan(
      (b) =>
        (b.records.appointments[1]!.data.arrival = {
          at: "2026-12-29T19:00:00Z",
          source: "qa_reception",
          reference: "qa",
        }),
    ).canImport,
    false,
  );
});
test("arrival alone and won opportunity never become sale evidence", () => {
  const b = operationQa(tenant);
  assert.ok(b.records.appointments[3]!.data.arrival);
  assert.equal(b.records.appointments[3]!.data.sale, undefined);
  assert.equal(b.records.opportunities[3]!.data.stageId, "stage-won");
});
test("sale requires explicit QA verification, source, VIN and unique folio", () => {
  for (const field of ["verified", "reference", "source"])
    assert.equal(plan((b) => delete b.records.appointments[4]!.data.sale[field]).canImport, false);
  assert.equal(plan((b) => delete b.records.appointments[4]!.data.vehicleVin).canImport, false);
});
test("completion timestamps belong only to completed tasks", () => {
  assert.equal(
    plan((b) => (b.records.tasks[0]!.data.completedAt = "2026-12-29T19:00:00Z")).canImport,
    false,
  );
  assert.equal(plan((b) => delete b.records.tasks[2]!.data.completedAt).canImport, false);
});
test("source fingerprint is stable and credentials are rejected", () => {
  const b = operationQa(tenant);
  assert.equal(checksum(b), checksum({ ...b, records: { ...b.records } }));
  assert.throws(() => parseOperations({ ...b, token: "secret" }, tenant));
});

test("field reconciliation detects native drift and compares instants across timezones", () => {
  const b = operationQa(tenant),
    d = b.records.tasks[0]!.data,
    ids = new Map([
      ["contacts:buyer", "contact"],
      ["opportunities:deal-working", "opportunity"],
    ]),
    emails = new Map([["advisor", "qa.meta.asesor@hgs.test"]]);
  const actual = {
    created_at: d.createdAt,
    updated_at: d.updatedAt,
    title: d.title,
    contact_id: "contact",
    assigned_user_id: "advisor",
    source_entity_type: "opportunity",
    source_entity_id: "opportunity",
    description: null,
    status: d.status,
    due_at: "2026-12-30T15:00:00Z",
    completed_at: null,
  };
  assert.ok(operationChecks(b, "tasks", "task-open", actual, ids, emails).every((c) => c.matches));
  assert.equal(
    operationChecks(b, "tasks", "task-open", { ...actual, status: "cancelled" }, ids, emails).find(
      (c) => c.field === "status",
    )!.matches,
    false,
  );
});
