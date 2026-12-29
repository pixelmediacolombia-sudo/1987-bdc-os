import assert from "node:assert/strict";
import test from "node:test";
import {
  COMMERCIAL_QUALIFICATION_RULE_VERSION,
  evaluateCommercialQualification,
} from "./commercial-qualification";

const complete = {
  contactReachable: true,
  specificRequest: "RAV4",
  purchaseWindow: "this_month" as const,
  intentConfirmed: true,
  bdcReviewed: false,
};

test("commercial qualification requires contact, a concrete request, a window and intent", () => {
  assert.equal(COMMERCIAL_QUALIFICATION_RULE_VERSION, "commercial_qualification_v1");
  assert.deepEqual(
    evaluateCommercialQualification(
      { ...complete, specificRequest: "" },
      { requireBdcReview: true },
    ),
    { status: "unclassified", reason: "request_missing" },
  );
  assert.deepEqual(
    evaluateCommercialQualification(
      { ...complete, purchaseWindow: "unknown" },
      { requireBdcReview: true },
    ),
    { status: "unclassified", reason: "purchase_window_missing" },
  );
  assert.deepEqual(
    evaluateCommercialQualification(
      { ...complete, intentConfirmed: false },
      { requireBdcReview: true },
    ),
    { status: "unclassified", reason: "intent_unconfirmed" },
  );
  assert.deepEqual(
    evaluateCommercialQualification(
      { ...complete, contactReachable: false },
      { requireBdcReview: true },
    ),
    { status: "unclassified", reason: "contact_unverified" },
  );
});

test("BDC review moves high potential to ready under the dealer rule", () => {
  assert.deepEqual(evaluateCommercialQualification(complete, { requireBdcReview: true }), {
    status: "high_potential",
    reason: "awaiting_bdc_review",
  });
  assert.deepEqual(
    evaluateCommercialQualification({ ...complete, bdcReviewed: true }, { requireBdcReview: true }),
    { status: "ready_to_advance", reason: "bdc_confirmed" },
  );
  assert.deepEqual(evaluateCommercialQualification(complete, { requireBdcReview: false }), {
    status: "ready_to_advance",
    reason: "policy_review_not_required",
  });
  assert.deepEqual(
    evaluateCommercialQualification(
      { ...complete, bdcReviewed: true, rejectionReason: "buyer_declined" },
      { requireBdcReview: true },
    ),
    { status: "not_potential", reason: "buyer_declined" },
  );
});
