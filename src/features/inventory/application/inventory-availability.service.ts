import type { Pool, PoolClient } from "pg";
import { withTenant } from "@/features/identity/infrastructure/persistence/postgres/tenant-transaction";
import {
  evaluateInventoryAvailability,
  type InventoryAvailabilityReason,
} from "@/features/inventory/domain/inventory-availability";
import type { InventoryOfferProof } from "@/features/inventory/domain/inventory-availability";

export type { InventoryOfferProof } from "@/features/inventory/domain/inventory-availability";
export type OfferCheck = {
  valid: boolean;
  reasonCode:
    | InventoryAvailabilityReason
    | "not_found"
    | "source_changed"
    | "price_changed"
    | "version_changed";
};
export type AvailableInventoryUnit = {
  vin: string;
  branchCode: string;
  stockNumber: string;
  year: number;
  make: string;
  model: string;
  trim: string | null;
  condition: string;
  priceCents: number;
  currency: string;
  mileage: number;
  promotionalTerms: string | null;
  listingUrl: string | null;
  photoUrls: string[];
  sourceUpdatedAt: Date;
  lastConfirmedAt: Date;
  proof: InventoryOfferProof;
};
export type InventorySourceHealth = {
  sourceId: string;
  status: "active" | "stale" | "interrupted" | "unverified";
  lastConfirmedAt: Date | null;
};

type Row = {
  vin: string;
  sourceId: string;
  branchCode: string;
  stockNumber: string;
  year: number;
  make: string;
  model: string;
  trim: string | null;
  condition: string;
  priceCents: string;
  currency: string;
  mileage: number;
  promotionalTerms: string | null;
  status: string;
  sourceUpdatedAt: Date;
  listingUrl: string | null;
  photoUrls: string[];
  rowVersion: number;
  confirmedVersion: number;
  sourceState: string | null;
  lastConfirmedAt: Date | null;
};
const FIELDS = `u.vin,u.source_id AS "sourceId",u.branch_code AS "branchCode",u.stock_number AS "stockNumber",
  u.year,u.make,u.model,u.trim,u.condition,u.price_cents AS "priceCents",u.currency,u.mileage,
  u.promotional_terms AS "promotionalTerms",u.status,u.source_updated_at AS "sourceUpdatedAt",
  u.listing_url AS "listingUrl",u.photo_urls AS "photoUrls",u.row_version AS "rowVersion",
  u.confirmed_version AS "confirmedVersion",s.state AS "sourceState",s.last_confirmed_at AS "lastConfirmedAt"`;
const JOIN = `FROM public.inventory_units u LEFT JOIN public.inventory_sources s
  ON s.tenant_id=u.tenant_id AND s.source_id=u.source_id`;

function reason(row: Row, now: Date): InventoryAvailabilityReason {
  return evaluateInventoryAvailability({
    status: row.status,
    rowVersion: row.rowVersion,
    confirmedVersion: row.confirmedVersion,
    sourceState: row.sourceState,
    sourceConfirmedAt: row.lastConfirmedAt,
    now,
  });
}

export async function listAvailableInventory(
  pool: Pool,
  dealerId: string,
  now = new Date(),
): Promise<AvailableInventoryUnit[]> {
  return withTenant(pool, dealerId, async (client) => {
    const rows = (
      await client.query<Row>(
        `SELECT ${FIELDS} ${JOIN}
      WHERE u.tenant_id=$1 AND u.status='available' AND u.confirmed_version=u.row_version
        AND s.state='active' AND s.last_confirmed_at >= $2 AND s.last_confirmed_at <= $3
      ORDER BY u.imported_at DESC LIMIT 500`,
        [dealerId, new Date(now.getTime() - 30 * 60_000), new Date(now.getTime() + 60_000)],
      )
    ).rows;
    return rows
      .filter((row) => reason(row, now) === "verified")
      .map((row) => ({
        vin: row.vin,
        branchCode: row.branchCode,
        stockNumber: row.stockNumber,
        year: row.year,
        make: row.make,
        model: row.model,
        trim: row.trim,
        condition: row.condition,
        priceCents: Number(row.priceCents),
        currency: row.currency.trim(),
        mileage: row.mileage,
        promotionalTerms: row.promotionalTerms,
        listingUrl: row.listingUrl,
        photoUrls: row.photoUrls,
        sourceUpdatedAt: row.sourceUpdatedAt,
        lastConfirmedAt: row.lastConfirmedAt!,
        proof: {
          vin: row.vin,
          sourceId: row.sourceId,
          priceCents: Number(row.priceCents),
          currency: row.currency.trim(),
          rowVersion: row.rowVersion,
        },
      }));
  });
}

export async function listInventorySourceHealth(
  pool: Pool,
  dealerId: string,
  now = new Date(),
): Promise<InventorySourceHealth[]> {
  return withTenant(pool, dealerId, async (client) => {
    const rows = (
      await client.query<{ sourceId: string; state: string; lastConfirmedAt: Date | null }>(
        `SELECT source_id AS "sourceId",state,last_confirmed_at AS "lastConfirmedAt"
         FROM public.inventory_sources WHERE tenant_id=$1 ORDER BY source_id`,
        [dealerId],
      )
    ).rows;
    return rows.map((row) => ({
      sourceId: row.sourceId,
      lastConfirmedAt: row.lastConfirmedAt,
      status:
        row.state === "interrupted"
          ? ("interrupted" as const)
          : !row.lastConfirmedAt
            ? ("unverified" as const)
            : now.getTime() - row.lastConfirmedAt.getTime() > 30 * 60 * 1000 ||
                row.lastConfirmedAt.getTime() - now.getTime() > 60_000
              ? ("stale" as const)
              : ("active" as const),
    }));
  });
}

export async function revalidateInventoryOffer(
  pool: Pool,
  dealerId: string,
  proof: InventoryOfferProof,
  now = new Date(),
): Promise<OfferCheck> {
  return withTenant(pool, dealerId, (client) =>
    revalidateInventoryOfferWithinTransaction(client, dealerId, proof, now),
  );
}

export async function revalidateInventoryOfferWithinTransaction(
  client: PoolClient,
  dealerId: string,
  proof: InventoryOfferProof,
  now = new Date(),
): Promise<OfferCheck> {
  const row = (
    await client.query<Row>(
      `SELECT ${FIELDS} ${JOIN}
    WHERE u.tenant_id=$1 AND u.vin=$2 FOR SHARE OF u`,
      [dealerId, proof.vin],
    )
  ).rows[0];
  if (!row) return { valid: false, reasonCode: "not_found" };
  if (row.sourceId !== proof.sourceId) return { valid: false, reasonCode: "source_changed" };
  const availability = reason(row, now);
  if (availability !== "verified") return { valid: false, reasonCode: availability };
  if (Number(row.priceCents) !== proof.priceCents || row.currency.trim() !== proof.currency)
    return { valid: false, reasonCode: "price_changed" };
  if (row.rowVersion !== proof.rowVersion) return { valid: false, reasonCode: "version_changed" };
  return { valid: true, reasonCode: "verified" };
}
