export const COMMERCIAL_SIGNAL_RULE_VERSION = "commercial_signal_v1";

export type CommercialSignalStatus = "excluded" | "pending" | "compared";
export type CommercialSignalReason =
  | "opportunity_lost"
  | "qualification_not_ready"
  | "duplicate_qualified_lead"
  | "consent_denied"
  | "consent_unconfirmed"
  | "source_unverified"
  | "identifier_missing"
  | "meta_permission_missing"
  | "eligible_for_comparison";

export function evaluateCommercialSignal(input: {
  opportunityStage: string;
  qualificationStatus: string | null;
  consentState: string;
  hasVerifiedSource: boolean;
  hasIdentifier: boolean;
  hasMetaPermission: boolean;
  hasQualifiedLeadForSource: boolean;
}): { status: CommercialSignalStatus; reasonCode: CommercialSignalReason } {
  if (input.opportunityStage === "lost")
    return { status: "excluded", reasonCode: "opportunity_lost" };
  if (input.qualificationStatus !== "ready_to_advance")
    return { status: "excluded", reasonCode: "qualification_not_ready" };
  if (input.hasQualifiedLeadForSource)
    return { status: "excluded", reasonCode: "duplicate_qualified_lead" };
  if (input.consentState === "denied") return { status: "excluded", reasonCode: "consent_denied" };
  if (input.consentState !== "granted")
    return { status: "pending", reasonCode: "consent_unconfirmed" };
  if (!input.hasVerifiedSource) return { status: "pending", reasonCode: "source_unverified" };
  if (!input.hasIdentifier) return { status: "pending", reasonCode: "identifier_missing" };
  if (!input.hasMetaPermission) return { status: "pending", reasonCode: "meta_permission_missing" };
  return { status: "compared", reasonCode: "eligible_for_comparison" };
}
