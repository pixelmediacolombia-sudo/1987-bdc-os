import test from "node:test";
import assert from "node:assert/strict";
import {
  compileWorkflow,
  qaInventory,
  verifyParity,
  sourceBundle,
  fingerprint,
} from "./workflow-migration.domain";

const advisor = "36693142-acbf-406c-ab31-96326a869c4f";
const bundle = () => qaInventory("240cfecd-e850-47e6-b426-c15910375bb9", advisor);
test("QA inventory explicitly distinguishes synthetic evidence from real GHL exports", () => {
  const b = bundle();
  assert.equal(sourceBundle(b).kind, "qa");
  assert.equal(b.workflows.length, 3);
  assert.throws(() => sourceBundle({ ...b, kind: "real" }));
});
test("supported source branches reconstruct with stable IDs and exact conditions", () => {
  const b = bundle(),
    w = b.workflows[0]!;
  const a = compileWorkflow(b.locationId, w);
  assert.deepEqual(a.issues, []);
  assert.deepEqual(a, compileWorkflow(b.locationId, w));
  assert.equal(verifyParity(b.locationId, w, a.definition).passed, true);
});
test("unknown actions block reconstruction instead of silently disappearing", () => {
  const b = bundle(),
    w = b.workflows[2]!,
    a = compileWorkflow(b.locationId, w);
  assert.match(a.issues.join(" "), /ghl.external.webhook/);
  assert.equal(verifyParity(b.locationId, w, a.definition).passed, false);
});
test("changed executable conditions fail parity", () => {
  const b = bundle(),
    w = b.workflows[0]!,
    a = compileWorkflow(b.locationId, w);
  const n = a.definition.nodes.find((n) => n.type === "condition.if")!;
  if (n.type === "condition.if")
    n.config = { field: "message.channel", operator: "equals", value: "instagram" };
  assert.equal(verifyParity(b.locationId, w, a.definition).passed, false);
});
test("missing branches and cycles cannot pass the source review", () => {
  const b = bundle(),
    w = b.workflows[0]!,
    a = compileWorkflow(b.locationId, w);
  a.definition.edges.pop();
  assert.equal(verifyParity(b.locationId, w, a.definition).passed, false);
});
test("changing only editor positions preserves parity", () => {
  const b = bundle(),
    w = b.workflows[0]!,
    a = compileWorkflow(b.locationId, w);
  a.definition.nodes[0]!.position = { x: 400, y: 500 };
  assert.equal(verifyParity(b.locationId, w, a.definition).passed, true);
});
test("wait and task actions are retained in the accepted source path", () => {
  const b = bundle(),
    w = b.workflows[1]!,
    a = compileWorkflow(b.locationId, w),
    result = verifyParity(b.locationId, w, a.definition);
  assert.equal(result.passed, true);
  assert.ok(result.cases[0]!.actual.includes("wait"));
  assert.equal(result.externalEffects, 0);
});
test("an expected path that skips an action fails rather than certifying an incomplete migration", () => {
  const b = bundle(),
    w = b.workflows[0]!;
  w.cases[0]!.expected = ["trigger", "channel", "end"];
  const a = compileWorkflow(b.locationId, w);
  assert.equal(verifyParity(b.locationId, w, a.definition).passed, false);
});
test("both condition branches and an actionable case are required", () => {
  const b = bundle(),
    w = b.workflows[0]!;
  w.cases = w.cases.slice(1);
  assert.equal(
    verifyParity(b.locationId, w, compileWorkflow(b.locationId, w).definition).passed,
    false,
  );
});
test("round-robin advisor order is part of the verified executable contract", () => {
  const b = bundle(),
    w = b.workflows[0]!;
  const step = w.steps.find((s) => s.type === "assign.round_robin")!;
  step.config.advisorIds = [advisor, "bdaf795f-d659-4819-bdf6-a9aa07e5894f"];
  const a = compileWorkflow(b.locationId, w);
  const node = a.definition.nodes.find((n) => n.type === "conversation.assign_round_robin")!;
  if (node.type === "conversation.assign_round_robin") node.config.advisorIds.reverse();
  assert.equal(verifyParity(b.locationId, w, a.definition).passed, false);
});
test("source fingerprints are stable across JSON object key ordering", () => {
  assert.equal(fingerprint({ a: 1, b: { c: 2, d: 3 } }), fingerprint({ b: { d: 3, c: 2 }, a: 1 }));
});
test("duplicate source identities and excessive inventories are rejected", () => {
  const b = bundle();
  assert.throws(() => sourceBundle({ ...b, workflows: [b.workflows[0], b.workflows[0]] }));
  assert.throws(() =>
    sourceBundle({ ...b, workflows: Array.from({ length: 21 }, () => b.workflows[0]) }),
  );
});
