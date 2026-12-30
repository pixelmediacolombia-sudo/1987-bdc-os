import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import {
  evaluatePilot,
  pilotFingerprint,
  pilotInput,
  pilotText,
  type PilotRefs,
  type PilotComparison,
} from "./pilot-domain";
import { pilotKeys } from "./pilot-scenario";

function fixture() {
  const refs = Object.fromEntries(
    [
      "contact",
      "conversation",
      "messageA",
      "messageB",
      "humanReply",
      "touchpointA",
      "touchpointB",
      "vehicleB",
      "alternativeVehicle",
      "inventorySource",
      "qualificationHistory",
      "opportunity",
      "arrivalAppointment",
      "saleAppointment",
      "task",
      "signal",
      "advisor",
    ].map((key) => [key, randomUUID()]),
  ) as unknown as PilotRefs;
  refs.advertisedVin = "1HGCM82633A004352";
  refs.alternativeVin = "1HGCM82633A004353";
  const actual: Record<string, Record<string, unknown>> = {
    [refs.contact]: { id: refs.contact },
    [refs.conversation]: { contact_id: refs.contact, assigned_user_id: refs.advisor },
    [refs.messageB]: { conversation_id: refs.conversation, direction: "inbound" },
    [refs.humanReply]: {
      sender_user_id: refs.advisor,
      direction: "outbound",
      status: "sent",
      provider_message_id: null,
      external_id: "qa-history:apx-p01:reply",
    },
    [refs.touchpointB]: {
      message_id: refs.messageB,
      advertised_vehicle_vin: refs.advertisedVin,
      provenance: "qa_local",
    },
    [refs.vehicleB]: { vin: refs.advertisedVin },
    [refs.alternativeVehicle]: { vin: refs.alternativeVin, status: "available" },
    [refs.opportunity]: { contact_id: refs.contact, assigned_user_id: refs.advisor, stage: "won" },
    [refs.saleAppointment]: {
      contact_id: refs.contact,
      assigned_user_id: refs.advisor,
      opportunity_id: refs.opportunity,
      vehicle_vin: refs.alternativeVin,
    },
    [refs.signal]: {
      contact_id: refs.contact,
      opportunity_id: refs.opportunity,
      source_message_id: refs.messageB,
      touchpoint_id: refs.touchpointB,
      status: "compared",
      emitter: "ghl",
      route_version: 1,
      delivery_review_required: true,
      delivery_attempts: 0,
      provider_ack_id: null,
      delivered_at: null,
      claim_token: null,
      claimed_at: null,
    },
  };
  const rows: PilotComparison[] = pilotKeys(refs).map((entry) => {
    let data = actual[entry.key] ?? {};
    if (entry.kind === "assistance") data = { mode: "human" };
    if (entry.kind === "qualification")
      data = {
        status: "ready_to_advance",
        source_message_id: refs.messageB,
        bdc_reviewed_by: refs.advisor,
      };
    if (entry.kind === "evidence")
      data =
        entry.key === refs.arrivalAppointment
          ? { arrival_at: "2026-12-30", sale_at: null, sale_folio: null }
          : {
              arrival_at: "2026-12-30",
              sale_at: "2026-12-30",
              sale_source: "qa_import",
              sale_folio: "QA-P01-fixture",
            };
    return {
      ...entry,
      snapshot: structuredClone(data),
      actual: structuredClone(data),
      matches: true,
      changedFields: [],
    };
  });
  const safety = {
    signals: 1,
    outboundMessages: 0,
    providerReceipts: 0,
    automationEvents: 0,
    legacyEvents: 0,
    activeReminders: 0,
    unexpectedLinks: 0,
  };
  return { refs, rows, safety };
}

test("APX-P01 evaluates twenty native records across four gates without approving production", () => {
  const f = fixture();
  const result = evaluatePilot(f.refs, f.rows, f.safety, true);
  assert.equal(result.matched, true);
  assert.equal(result.productionReady, false);
  assert.equal(result.realBlockers.length, 4);
  assert.deepEqual([...new Set(result.checks.map((check) => check.gate))], [1, 2, 3, 4]);
});
test("APX-P01 must follow ad B and the same buyer, not a different conversation source", () => {
  const f = fixture();
  f.rows.find((row) => row.key === f.refs.touchpointB)!.actual!.message_id = f.refs.messageA;
  f.rows.find((row) => row.kind === "opportunity")!.actual!.contact_id = randomUUID();
  const failed = evaluatePilot(f.refs, f.rows, f.safety, true)
    .checks.filter((check) => !check.passed)
    .map((check) => check.code);
  assert.ok(failed.includes("ad_b_origin"));
  assert.ok(failed.includes("same_buyer"));
});
test("APX-P01 never promotes arrival or a won opportunity into a sale", () => {
  const f = fixture();
  const sale = f.rows.find((row) => row.kind === "evidence" && row.key === f.refs.saleAppointment)!;
  sale.actual!.sale_at = null;
  sale.actual!.sale_folio = null;
  assert.equal(
    evaluatePilot(f.refs, f.rows, f.safety, true).checks.find(
      (check) => check.code === "alternative_sale_qa",
    )!.passed,
    false,
  );
  const arrived = f.rows.find(
    (row) => row.kind === "evidence" && row.key === f.refs.arrivalAppointment,
  )!;
  arrived.actual!.sale_at = "2026-12-30";
  assert.equal(
    evaluatePilot(f.refs, f.rows, f.safety, true).checks.find(
      (check) => check.code === "arrival_is_not_sale",
    )!.passed,
    false,
  );
});
test("APX-P01 does not accept an attempted, unfrozen, claimed or acknowledged signal", () => {
  for (const change of [
    { delivery_attempts: 1 },
    { delivery_review_required: false },
    { claim_token: randomUUID() },
    { provider_ack_id: "QA-NOT-REAL" },
    { delivered_at: "2026-12-30" },
    { source_message_id: randomUUID() },
  ]) {
    const f = fixture();
    Object.assign(f.rows.find((row) => row.kind === "signal")!.actual!, change);
    assert.equal(evaluatePilot(f.refs, f.rows, f.safety, true).matched, false);
  }
});
test("APX-P01 blocks pending activity, duplicates, changed routes and absent records", () => {
  for (const key of [
    "outboundMessages",
    "providerReceipts",
    "automationEvents",
    "legacyEvents",
    "activeReminders",
    "unexpectedLinks",
  ]) {
    const f = fixture();
    f.safety[key as keyof typeof f.safety] = 1;
    assert.equal(evaluatePilot(f.refs, f.rows, f.safety, true).matched, false, key);
  }
  const f = fixture();
  assert.equal(evaluatePilot(f.refs, f.rows, { ...f.safety, signals: 2 }, true).matched, false);
  assert.equal(evaluatePilot(f.refs, f.rows, f.safety, false).matched, false);
  assert.equal(evaluatePilot(f.refs, f.rows.slice(1), f.safety, true).matched, false);
});
test("APX-P01 requires human mode and the assigned advisor; QA history cannot have a provider receipt", () => {
  const f = fixture();
  f.rows.find((row) => row.kind === "assistance")!.actual!.mode = "assisted";
  f.rows.find((row) => row.key === f.refs.humanReply)!.actual!.provider_message_id = "unreviewed";
  f.rows.find((row) => row.kind === "opportunity")!.actual!.assigned_user_id = randomUUID();
  const result = evaluatePilot(f.refs, f.rows, f.safety, true);
  assert.equal(result.matched, false);
  assert.ok(result.checks.filter((check) => !check.passed).length >= 3);
});
test("APX-P01 manual drift stays visible rather than rewriting its stored snapshot", () => {
  const f = fixture();
  f.rows[0]!.actual = { changed: true };
  f.rows[0]!.matches = false;
  const before = structuredClone(f.rows[0]!.snapshot);
  assert.equal(evaluatePilot(f.refs, f.rows, f.safety, true).matched, false);
  assert.deepEqual(f.rows[0]!.snapshot, before);
});
test("APX-P01 snapshot integrity handles key order and dates while detecting changed evidence", () => {
  assert.equal(
    pilotFingerprint({ b: 2, a: new Date("2026-12-30T12:00:00Z") }),
    pilotFingerprint({ a: "2026-12-30T12:00:00.000Z", b: 2 }),
  );
  assert.notEqual(pilotFingerprint({ marketing: false }), pilotFingerprint({ marketing: true }));
  assert.throws(() => pilotInput({ confirm: true, activateProvider: true }, ["confirm"]));
  assert.throws(() => pilotInput([], []));
  assert.throws(() => pilotText("x\nsecret"));
});
