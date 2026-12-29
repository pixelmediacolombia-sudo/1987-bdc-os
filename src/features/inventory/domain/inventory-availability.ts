export const INVENTORY_MAX_CONFIRMATION_AGE_MS = 30 * 60 * 1000;

export type InventoryAvailabilityReason =
  | "verified"
  | "reserved"
  | "sold"
  | "unavailable"
  | "source_missing"
  | "source_interrupted"
  | "source_stale"
  | "unit_unconfirmed";

export function evaluateInventoryAvailability(input: {
  status: string;
  rowVersion: number;
  confirmedVersion: number;
  sourceState: string | null;
  sourceConfirmedAt: Date | null;
  now: Date;
}): InventoryAvailabilityReason {
  if (input.status === "reserved" || input.status === "sold" || input.status === "unavailable")
    return input.status;
  if (input.status !== "available") return "unavailable";
  if (!input.sourceState || !input.sourceConfirmedAt) return "source_missing";
  if (input.sourceState !== "active") return "source_interrupted";
  const age = input.now.getTime() - input.sourceConfirmedAt.getTime();
  if (age < -60_000 || age > INVENTORY_MAX_CONFIRMATION_AGE_MS) return "source_stale";
  if (input.rowVersion !== input.confirmedVersion) return "unit_unconfirmed";
  return "verified";
}

export type InventoryOfferProof = {
  vin: string;
  sourceId: string;
  priceCents: number;
  currency: string;
  rowVersion: number;
};

export function parseInventoryOfferProof(body: unknown): InventoryOfferProof | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
  const value = body as Record<string, unknown>;
  if (
    Object.keys(value).some(
      (key) => !["vin", "sourceId", "priceCents", "currency", "rowVersion"].includes(key),
    ) ||
    typeof value.vin !== "string" ||
    !/^[A-HJ-NPR-Z0-9]{17}$/.test(value.vin) ||
    typeof value.sourceId !== "string" ||
    !/^[a-zA-Z0-9_.:-]{1,100}$/.test(value.sourceId) ||
    typeof value.priceCents !== "number" ||
    !Number.isSafeInteger(value.priceCents) ||
    value.priceCents < 0 ||
    typeof value.currency !== "string" ||
    !/^[A-Z]{3}$/.test(value.currency) ||
    typeof value.rowVersion !== "number" ||
    !Number.isSafeInteger(value.rowVersion) ||
    value.rowVersion < 1
  )
    return undefined;
  return value as InventoryOfferProof;
}
