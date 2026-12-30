import assert from "node:assert/strict";
import test from "node:test";
import {
  allowedReviewOutcomes,
  isSignalReconciled,
  reviewEvidenceKind,
  signalFingerprint,
  SignalOperationError,
  type SignalReviewFacts,
} from "./signal-review.domain";

function facts(overrides: Partial<SignalReviewFacts> = {}): SignalReviewFacts {
  return {
    source: "commercial",
    recordId: "event-record",
    eventId: "stable-event",
    channel: "whatsapp",
    label: "Synthetic review fixture",
    status: "compared",
    emitter: "hgs_direct",
    attempts: 0,
    ackId: null,
    deliveredAt: null,
    error: null,
    isQa: false,
    frozen: false,
    inFlight: false,
    snapshot: { id: "stable-event", attempts: 0, status: "compared" },
    reviewId: null,
    reviewOutcome: null,
    reviewFingerprint: null,
    reviewReference: null,
    reviewNote: null,
    reviewActor: null,
    reviewedAt: null,
    ...overrides,
  };
}

for (const error of [
  "delivery_outcome_unknown",
  "meta_http_408",
  "meta_http_409",
  "meta_http_503",
]) {
  test(`A real ${error} outcome stays blocked without verifiable evidence`, () => {
    const event = facts({ status: "failed", attempts: 1, error });
    assert.deepEqual(allowedReviewOutcomes(event), ["hold"]);
    assert.throws(
      () => reviewEvidenceKind(event, "not_delivered", "ticket:review"),
      SignalOperationError,
    );
  });
}

test("An unattempted event can be frozen as not delivered without fabricating a receipt", () => {
  const event = facts();
  assert.deepEqual(allowedReviewOutcomes(event), ["hold", "not_delivered"]);
  assert.equal(
    reviewEvidenceKind(event, "not_delivered", "ticket:never-attempted"),
    "reviewed_not_delivered",
  );
});

test("A definite validation rejection can be reviewed, but never as delivered", () => {
  const event = facts({ status: "failed", attempts: 1, error: "meta_http_400" });
  assert.deepEqual(allowedReviewOutcomes(event), ["hold", "not_delivered"]);
  assert.throws(
    () => reviewEvidenceKind(event, "delivered", "fabricated-receipt"),
    SignalOperationError,
  );
});

test("An existing real receipt must match the recorded identifier, emitter, state and date", () => {
  const event = facts({
    status: "sent",
    attempts: 1,
    ackId: "recorded-receipt",
    deliveredAt: "2026-12-30T14:00:00Z",
  });
  assert.equal(reviewEvidenceKind(event, "delivered", "recorded-receipt"), "ledger_receipt");
  assert.throws(
    () => reviewEvidenceKind(event, "delivered", "new-unverified-receipt"),
    SignalOperationError,
  );
  for (const invalid of [
    { emitter: "ghl" as const },
    { deliveredAt: "not-a-date" },
    { error: "delivery_outcome_unknown" },
    { status: "failed" },
    { ackId: " " },
  ])
    assert.ok(!allowedReviewOutcomes(facts({ ...event, ...invalid })).includes("delivered"));
});

test("QA evidence remains synthetic and requires its explicit reference prefix", () => {
  const event = facts({
    isQa: true,
    status: "failed",
    attempts: 1,
    error: "delivery_outcome_unknown",
  });
  assert.equal(reviewEvidenceKind(event, "delivered", "qa:synthetic-receipt"), "qa_local");
  assert.throws(
    () => reviewEvidenceKind(event, "delivered", "provider-receipt"),
    SignalOperationError,
  );
});

test("Even QA cannot close an event while its provider request is in flight", () => {
  const event = facts({ isQa: true, inFlight: true });
  assert.deepEqual(allowedReviewOutcomes(event), ["hold"]);
  assert.throws(
    () => reviewEvidenceKind(event, "not_delivered", "qa:in-flight"),
    SignalOperationError,
  );
});

test("A changed snapshot invalidates a previous review; a hold never unlocks cutover", () => {
  const event = facts({ frozen: true, reviewId: "review", reviewOutcome: "not_delivered" });
  event.reviewFingerprint = signalFingerprint(event);
  assert.equal(isSignalReconciled(event), true);
  assert.equal(
    isSignalReconciled({
      ...event,
      snapshot: { id: "stable-event", attempts: 1, status: "failed" },
    }),
    false,
  );
  assert.equal(isSignalReconciled({ ...event, reviewOutcome: "hold" }), false);
  assert.equal(isSignalReconciled({ ...event, frozen: false }), false);
  assert.equal(isSignalReconciled({ ...event, inFlight: true }), false);
});

test("The snapshot fingerprint is independent of object key order", () => {
  assert.equal(
    signalFingerprint(facts({ snapshot: { b: [2, { c: 3, a: 1 }], a: 1 } })),
    signalFingerprint(facts({ snapshot: { a: 1, b: [2, { a: 1, c: 3 }] } })),
  );
});

for (const emitter of ["ghl", null] as const) {
  test(`A real ${emitter ?? "unassigned"} emitter cannot be reconciled using HGS attempt counters`, () => {
    const event = facts({ emitter });
    assert.deepEqual(allowedReviewOutcomes(event), ["hold"]);
    assert.throws(
      () => reviewEvidenceKind(event, "not_delivered", "ticket:external-state-unknown"),
      SignalOperationError,
    );
    assert.deepEqual(
      allowedReviewOutcomes(
        facts({ emitter, status: "failed", attempts: 1, error: "meta_http_400" }),
      ),
      ["hold"],
    );
  });
}
