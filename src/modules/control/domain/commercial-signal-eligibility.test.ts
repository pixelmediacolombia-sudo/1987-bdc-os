import assert from "node:assert/strict";
import test from "node:test";
import { evaluateCommercialSignal } from "./commercial-signal-eligibility";

const eligible = {
  opportunityStage: "working",
  qualificationStatus: "ready_to_advance",
  consentState: "granted",
  hasVerifiedSource: true,
  hasIdentifier: true,
  hasMetaPermission: true,
  hasQualifiedLeadForSource: false,
};

test("PO-M03 compares only an eligible reviewed opportunity with a verified source", () => {
  assert.deepEqual(evaluateCommercialSignal(eligible), {
    status: "compared",
    reasonCode: "eligible_for_comparison",
  });
  assert.deepEqual(
    evaluateCommercialSignal({ ...eligible, qualificationStatus: "high_potential" }),
    { status: "excluded", reasonCode: "qualification_not_ready" },
  );
  assert.deepEqual(evaluateCommercialSignal({ ...eligible, hasVerifiedSource: false }), {
    status: "pending",
    reasonCode: "source_unverified",
  });
  assert.deepEqual(evaluateCommercialSignal({ ...eligible, consentState: "unknown" }), {
    status: "pending",
    reasonCode: "consent_unconfirmed",
  });
  assert.deepEqual(evaluateCommercialSignal({ ...eligible, consentState: "denied" }), {
    status: "excluded",
    reasonCode: "consent_denied",
  });
  assert.deepEqual(evaluateCommercialSignal({ ...eligible, hasQualifiedLeadForSource: true }), {
    status: "excluded",
    reasonCode: "duplicate_qualified_lead",
  });
  assert.deepEqual(evaluateCommercialSignal({ ...eligible, hasMetaPermission: false }), {
    status: "pending",
    reasonCode: "meta_permission_missing",
  });
});
