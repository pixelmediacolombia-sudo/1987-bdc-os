import { createHash } from "node:crypto";

export type InventoryUnit = {
  vin: string;
  branchCode: string;
  stockNumber: string;
  year: number;
  make: string;
  model: string;
  trim: string | null;
  condition: "new" | "used";
  priceCents: number;
  currency: string;
  mileage: number;
  promotionalTerms: string | null;
  status: "available" | "reserved" | "sold" | "unavailable";
  sourceUpdatedAt: string;
  listingUrl: string | null;
  photoUrls: string[];
};
export type InventoryFeed = {
  dealerId: string;
  sourceId: string;
  sourceStatus: "confirmed" | "interrupted";
  snapshotComplete: boolean;
  units: unknown[];
};
export type InventoryRowError = { row: number; code: string };

const string = (value: unknown, max = 160): string | undefined =>
  typeof value === "string" && value.trim() && value.trim().length <= max
    ? value.trim()
    : undefined;
const natural = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const httpsUrl = (value: unknown): string | undefined => {
  if (value === null || value === undefined || value === "") return undefined;
  if (typeof value !== "string" || value.length > 2048) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.toString() : undefined;
  } catch {
    return undefined;
  }
};

export function parseInventoryUnit(value: unknown): { unit?: InventoryUnit; error?: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { error: "invalid_row" };
  const row = value as Record<string, unknown>;
  const vin = string(row.vin, 17)?.toUpperCase();
  if (!vin || !/^[A-HJ-NPR-Z0-9]{17}$/.test(vin)) return { error: "invalid_vin" };
  const branchCode = string(row.branchCode, 80);
  const stockNumber = string(row.stockNumber, 80);
  if (!branchCode || !stockNumber) return { error: "missing_branch_or_stock" };
  const year = natural(row.year);
  if (year === undefined || year < 1886 || year > new Date().getUTCFullYear() + 2)
    return { error: "invalid_year" };
  const make = string(row.make, 100);
  const model = string(row.model, 100);
  if (!make || !model) return { error: "missing_make_or_model" };
  if (row.condition !== "new" && row.condition !== "used") return { error: "invalid_condition" };
  const priceCents = natural(row.priceCents);
  const currency = string(row.currency, 3)?.toUpperCase();
  const mileage = natural(row.mileage);
  if (
    priceCents === undefined ||
    !currency ||
    !/^[A-Z]{3}$/.test(currency) ||
    mileage === undefined
  )
    return { error: "invalid_price_or_mileage" };
  if (!["available", "reserved", "sold", "unavailable"].includes(String(row.status)))
    return { error: "invalid_status" };
  const sourceUpdatedAt = string(row.sourceUpdatedAt, 40);
  const timestamp = sourceUpdatedAt ? Date.parse(sourceUpdatedAt) : NaN;
  if (!sourceUpdatedAt || !Number.isFinite(timestamp) || !/^\d{4}-\d\d-\d\dT/.test(sourceUpdatedAt))
    return { error: "invalid_source_time" };
  if (row.listingUrl && !httpsUrl(row.listingUrl)) return { error: "invalid_listing_url" };
  if (row.photoUrls !== undefined && !Array.isArray(row.photoUrls))
    return { error: "invalid_photo_urls" };
  const photos = row.photoUrls as unknown[] | undefined;
  if (photos && (photos.length > 30 || photos.some((item) => !httpsUrl(item))))
    return { error: "invalid_photo_urls" };
  const photoUrls =
    row.photosApproved === true ? (photos ?? []).map((item) => httpsUrl(item)!) : [];
  const trim = row.trim == null || row.trim === "" ? null : string(row.trim, 100);
  const promotionalTerms =
    row.promotionalTerms == null || row.promotionalTerms === ""
      ? null
      : string(row.promotionalTerms, 1000);
  if (trim === undefined || promotionalTerms === undefined) return { error: "invalid_text" };
  return {
    unit: {
      vin,
      branchCode,
      stockNumber,
      year,
      make,
      model,
      trim,
      condition: row.condition,
      priceCents,
      currency,
      mileage,
      promotionalTerms,
      status: row.status as InventoryUnit["status"],
      sourceUpdatedAt: new Date(timestamp).toISOString(),
      listingUrl: httpsUrl(row.listingUrl) ?? null,
      photoUrls,
    },
  };
}

export function parseInventoryFeed(value: unknown): {
  feed: InventoryFeed;
  errors: InventoryRowError[];
  units: InventoryUnit[];
} {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid_feed");
  const raw = value as Record<string, unknown>;
  const dealerId = string(raw.dealerId, 36);
  const sourceId = string(raw.sourceId, 100);
  if (
    !dealerId ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(dealerId) ||
    !sourceId ||
    !/^[a-zA-Z0-9_.:-]+$/.test(sourceId) ||
    !Array.isArray(raw.units) ||
    raw.units.length > 10_000 ||
    (raw.sourceStatus !== undefined &&
      raw.sourceStatus !== "confirmed" &&
      raw.sourceStatus !== "interrupted") ||
    (raw.snapshotComplete !== undefined && typeof raw.snapshotComplete !== "boolean") ||
    (raw.sourceStatus === "interrupted" && raw.units.length !== 0)
  ) {
    throw new Error("invalid_feed");
  }
  const errors: InventoryRowError[] = [];
  const units: InventoryUnit[] = [];
  const seen = new Set<string>();
  for (const [index, row] of raw.units.entries()) {
    const parsed = parseInventoryUnit(row);
    if (!parsed.unit) {
      errors.push({ row: index + 1, code: parsed.error ?? "invalid_row" });
      continue;
    }
    if (seen.has(parsed.unit.vin)) {
      errors.push({ row: index + 1, code: "duplicate_vin_in_feed" });
      continue;
    }
    seen.add(parsed.unit.vin);
    units.push(parsed.unit);
  }
  return {
    feed: {
      dealerId,
      sourceId,
      sourceStatus: raw.sourceStatus === "interrupted" ? "interrupted" : "confirmed",
      snapshotComplete: raw.snapshotComplete === true,
      units: raw.units,
    },
    errors,
    units,
  };
}

export const inventoryHash = (value: unknown): string =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
