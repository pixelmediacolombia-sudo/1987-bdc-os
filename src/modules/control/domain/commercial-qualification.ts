export const COMMERCIAL_QUALIFICATION_RULE_VERSION = "commercial_qualification_v1";

export type CommercialQualificationStatus =
  "unclassified" | "high_potential" | "ready_to_advance" | "not_potential";
export type PurchaseWindow = "this_week" | "this_month" | "later" | "unknown";
export type CommercialRejectionReason = "buyer_declined" | "not_in_market" | "invalid_request";
export type CommercialQualificationReason =
  | "contact_unverified"
  | "request_missing"
  | "purchase_window_missing"
  | "intent_unconfirmed"
  | "awaiting_bdc_review"
  | "bdc_confirmed"
  | "policy_review_not_required"
  | CommercialRejectionReason;

export type CommercialQualificationEvidence = {
  contactReachable: boolean;
  specificRequest: string;
  purchaseWindow: PurchaseWindow;
  intentConfirmed: boolean;
  bdcReviewed: boolean;
  rejectionReason?: CommercialRejectionReason;
};

export function evaluateCommercialQualification(
  evidence: CommercialQualificationEvidence,
  policy: { requireBdcReview: boolean },
): { status: CommercialQualificationStatus; reason: CommercialQualificationReason } {
  if (evidence.bdcReviewed && evidence.rejectionReason) {
    return { status: "not_potential", reason: evidence.rejectionReason };
  }
  if (!evidence.contactReachable) return { status: "unclassified", reason: "contact_unverified" };
  if (!evidence.specificRequest.trim())
    return { status: "unclassified", reason: "request_missing" };
  if (evidence.purchaseWindow === "unknown")
    return { status: "unclassified", reason: "purchase_window_missing" };
  if (!evidence.intentConfirmed) return { status: "unclassified", reason: "intent_unconfirmed" };
  if (policy.requireBdcReview && !evidence.bdcReviewed) {
    return { status: "high_potential", reason: "awaiting_bdc_review" };
  }
  return {
    status: "ready_to_advance",
    reason: evidence.bdcReviewed ? "bdc_confirmed" : "policy_review_not_required",
  };
}
