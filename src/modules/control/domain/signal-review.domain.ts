import { createHash } from "node:crypto";

export type SignalSource = "commercial" | "legacy";
export type ReviewOutcome = "hold" | "delivered" | "not_delivered";
export type SignalChannel = "whatsapp" | "messenger" | "instagram";
export type SignalEmitter = "ghl" | "hgs_direct";

export type SignalReviewFacts = {
  source: SignalSource;
  recordId: string;
  eventId: string;
  channel: SignalChannel | null;
  label: string;
  status: string;
  emitter: SignalEmitter | null;
  attempts: number;
  ackId: string | null;
  deliveredAt: string | null;
  error: string | null;
  isQa: boolean;
  frozen: boolean;
  inFlight: boolean;
  snapshot: unknown;
  reviewId: string | null;
  reviewOutcome: ReviewOutcome | null;
  reviewFingerprint: string | null;
  reviewReference: string | null;
  reviewNote: string | null;
  reviewActor: string | null;
  reviewedAt: Date | null;
};

export class SignalOperationError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b, "en"))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function signalFingerprint(facts: SignalReviewFacts): string {
  return createHash("sha256").update(canonical(facts.snapshot)).digest("hex");
}

export function allowedReviewOutcomes(facts: SignalReviewFacts): ReviewOutcome[] {
  if (facts.inFlight) return ["hold"];
  if (facts.isQa) return ["hold", "delivered", "not_delivered"];
  // Our attempt/receipt ledger cannot prove what an unintegrated external emitter did.
  if (facts.emitter !== "hgs_direct") return ["hold"];
  const outcomes: ReviewOutcome[] = ["hold"];
  const uncertain = facts.error === "delivery_outcome_unknown";
  if (
    !uncertain &&
    facts.emitter === "hgs_direct" &&
    ["sent", "confirmed"].includes(facts.status) &&
    facts.ackId?.trim() &&
    facts.deliveredAt &&
    Number.isFinite(Date.parse(facts.deliveredAt))
  )
    outcomes.push("delivered");
  const neverAttempted =
    facts.attempts === 0 &&
    facts.status !== "failed" &&
    ["pending", "compared"].includes(facts.status) &&
    !facts.ackId &&
    !facts.deliveredAt &&
    !facts.error;
  const definiteRejection =
    facts.status === "failed" &&
    /^meta_http_(400|401|403|404|405|413|415|422|429)$/.test(facts.error ?? "") &&
    !facts.ackId;
  if (!uncertain && (neverAttempted || definiteRejection)) outcomes.push("not_delivered");
  return outcomes;
}

export function reviewEvidenceKind(
  facts: SignalReviewFacts,
  outcome: ReviewOutcome,
  reference: string,
) {
  if (!allowedReviewOutcomes(facts).includes(outcome)) {
    throw new SignalOperationError(
      422,
      "insufficient_evidence",
      "El resultado requiere evidencia adicional; conserva el evento en revisión.",
    );
  }
  if (outcome === "hold") return "manual_hold";
  if (facts.isQa) {
    if (!reference.startsWith("qa:")) {
      throw new SignalOperationError(
        422,
        "qa_reference_required",
        "La referencia de una conciliación sintética debe comenzar por qa:.",
      );
    }
    return "qa_local";
  }
  if (outcome === "delivered" && reference !== facts.ackId?.trim()) {
    throw new SignalOperationError(
      422,
      "ack_mismatch",
      "La referencia debe coincidir con el acuse existente; no se aceptan acuses inventados.",
    );
  }
  return outcome === "delivered" ? "ledger_receipt" : "reviewed_not_delivered";
}

export function isSignalReconciled(facts: SignalReviewFacts): boolean {
  return Boolean(
    facts.frozen &&
    !facts.inFlight &&
    facts.reviewId &&
    facts.reviewFingerprint === signalFingerprint(facts) &&
    facts.reviewOutcome &&
    facts.reviewOutcome !== "hold" &&
    allowedReviewOutcomes(facts).includes(facts.reviewOutcome),
  );
}

export function publicSignalReview(facts: SignalReviewFacts) {
  return {
    source: facts.source,
    recordId: facts.recordId,
    eventId: facts.eventId,
    channel: facts.channel,
    label: facts.label,
    status: facts.status,
    emitter: facts.emitter,
    attempts: facts.attempts,
    ackId: facts.ackId,
    deliveredAt: facts.deliveredAt,
    error: facts.error,
    isQa: facts.isQa,
    frozen: facts.frozen,
    inFlight: facts.inFlight,
    fingerprint: signalFingerprint(facts),
    allowedOutcomes: allowedReviewOutcomes(facts),
    reconciled: isSignalReconciled(facts),
    stale: Boolean(facts.reviewId && facts.reviewFingerprint !== signalFingerprint(facts)),
    review: facts.reviewId
      ? {
          id: facts.reviewId,
          outcome: facts.reviewOutcome,
          reference: facts.reviewReference,
          note: facts.reviewNote,
          actor: facts.reviewActor,
          createdAt: facts.reviewedAt,
        }
      : null,
  };
}
