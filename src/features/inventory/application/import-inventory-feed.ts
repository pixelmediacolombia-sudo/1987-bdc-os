import type { Pool } from "pg";
import { withTenant } from "@/features/identity/infrastructure/persistence/postgres/tenant-transaction";
import {
  inventoryHash,
  parseInventoryFeed,
  type InventoryRowError,
} from "@/features/inventory/domain/inventory-contract";

export type InventoryImportResult = {
  batchId: string;
  totalRows: number;
  inserted: number;
  updated: number;
  unchanged: number;
  rejected: number;
  confirmationStatus: "confirmed" | "partial" | "interrupted";
  errors: InventoryRowError[];
};

export async function importInventoryFeed(
  pool: Pool,
  input: unknown,
  actorUserId?: string,
): Promise<InventoryImportResult> {
  const parsed = parseInventoryFeed(input);
  const { dealerId, sourceId } = parsed.feed;
  const errors = [...parsed.errors];
  return withTenant(pool, dealerId, async (client) => {
    if (
      (await client.query("SELECT 1 FROM public.tenants WHERE dealer_id=$1", [dealerId]))
        .rowCount !== 1
    ) {
      throw new Error("unknown_dealer");
    }
    // Serializes overlapping imports across sources for this dealer. Missing rows are never marked sold.
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      `inventory:${dealerId}`,
    ]);
    let inserted = 0,
      updated = 0,
      unchanged = 0;
    for (const unit of parsed.units) {
      const row =
        parsed.feed.units.findIndex(
          (candidate) =>
            candidate &&
            typeof candidate === "object" &&
            !Array.isArray(candidate) &&
            String((candidate as Record<string, unknown>).vin).toUpperCase() === unit.vin,
        ) + 1;
      const existing = (
        await client.query<{ source_id: string; source_updated_at: Date; content_hash: string }>(
          "SELECT source_id,source_updated_at,content_hash FROM public.inventory_units WHERE tenant_id=$1 AND vin=$2 FOR UPDATE",
          [dealerId, unit.vin],
        )
      ).rows[0];
      if (existing?.source_id && existing.source_id !== sourceId) {
        errors.push({ row, code: "vin_owned_by_other_source" });
        continue;
      }
      if (existing && existing.source_updated_at.getTime() > Date.parse(unit.sourceUpdatedAt)) {
        errors.push({ row, code: "stale_source_row" });
        continue;
      }
      const hash = inventoryHash(unit);
      if (existing?.content_hash === hash) {
        unchanged += 1;
        continue;
      }
      const fields = [
        dealerId,
        sourceId,
        unit.vin,
        unit.branchCode,
        unit.stockNumber,
        unit.year,
        unit.make,
        unit.model,
        unit.trim,
        unit.condition,
        unit.priceCents,
        unit.currency,
        unit.mileage,
        unit.promotionalTerms,
        unit.status,
        unit.sourceUpdatedAt,
        unit.listingUrl,
        JSON.stringify(unit.photoUrls),
        hash,
      ];
      if (existing) {
        await client.query(
          `UPDATE public.inventory_units SET branch_code=$4,stock_number=$5,year=$6,
          make=$7,model=$8,trim=$9,condition=$10,price_cents=$11,currency=$12,mileage=$13,
          promotional_terms=$14,status=$15,source_updated_at=$16,listing_url=$17,
          photo_urls=$18::jsonb,content_hash=$19,row_version=row_version+1,imported_at=now()
          WHERE tenant_id=$1 AND source_id=$2 AND vin=$3`,
          fields,
        );
        updated += 1;
      } else {
        await client.query(
          `INSERT INTO public.inventory_units
          (tenant_id,source_id,vin,branch_code,stock_number,year,make,model,trim,condition,
           price_cents,currency,mileage,promotional_terms,status,source_updated_at,listing_url,photo_urls,content_hash)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18::jsonb,$19)`,
          fields,
        );
        inserted += 1;
      }
    }
    const confirmationStatus =
      parsed.feed.sourceStatus === "interrupted"
        ? "interrupted"
        : parsed.feed.snapshotComplete && errors.length === 0
          ? "confirmed"
          : "partial";
    if (confirmationStatus === "confirmed") {
      await client.query(
        `UPDATE public.inventory_units SET row_version=row_version+1,confirmed_version=0,confirmed_at=NULL
        WHERE tenant_id=$1 AND source_id=$2 AND vin <> ALL($3::text[])`,
        [dealerId, sourceId, parsed.units.map((unit) => unit.vin)],
      );
      await client.query(
        `UPDATE public.inventory_units SET confirmed_version=row_version,confirmed_at=now()
        WHERE tenant_id=$1 AND source_id=$2 AND vin=ANY($3::text[])`,
        [dealerId, sourceId, parsed.units.map((unit) => unit.vin)],
      );
      await client.query(
        `INSERT INTO public.inventory_sources
        (tenant_id,source_id,state,last_confirmed_at,interrupted_at)
        VALUES ($1,$2,'active',now(),NULL)
        ON CONFLICT (tenant_id,source_id) DO UPDATE SET
          state='active',last_confirmed_at=now(),interrupted_at=NULL,updated_at=now()`,
        [dealerId, sourceId],
      );
    } else if (confirmationStatus === "interrupted") {
      await client.query(
        `UPDATE public.inventory_units SET row_version=row_version+1,confirmed_version=0,confirmed_at=NULL
        WHERE tenant_id=$1 AND source_id=$2`,
        [dealerId, sourceId],
      );
      await client.query(
        `INSERT INTO public.inventory_sources
        (tenant_id,source_id,state,interrupted_at)
        VALUES ($1,$2,'interrupted',now())
        ON CONFLICT (tenant_id,source_id) DO UPDATE SET
          state='interrupted',interrupted_at=now(),updated_at=now()`,
        [dealerId, sourceId],
      );
    }
    const batch = await client.query<{ id: string }>(
      `INSERT INTO public.inventory_import_batches
      (tenant_id,source_id,feed_hash,total_rows,inserted_rows,updated_rows,unchanged_rows,rejected_rows,confirmation_status,imported_by_user_id)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id::text`,
      [
        dealerId,
        sourceId,
        inventoryHash(input),
        parsed.feed.units.length,
        inserted,
        updated,
        unchanged,
        errors.length,
        confirmationStatus,
        actorUserId ?? null,
      ],
    );
    return {
      batchId: batch.rows[0]!.id,
      totalRows: parsed.feed.units.length,
      inserted,
      updated,
      unchanged,
      rejected: errors.length,
      confirmationStatus,
      errors,
    };
  });
}
