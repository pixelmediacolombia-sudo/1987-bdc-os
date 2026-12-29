import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Pool } from "pg";
import { withTenant } from "@/features/identity/infrastructure/persistence/postgres/tenant-transaction";
import { importInventoryFeed } from "./import-inventory-feed";

test(
  "PO-I01 imports twice without duplication, preserves valid rows on partial failure and isolates dealers",
  {
    skip: process.env.INVENTORY_LOCAL_E2E !== "1",
  },
  async () => {
    const url = process.env.DATABASE_URL;
    if (!url?.includes("po_m02_qa_") || process.env.PGSSL !== "false")
      throw new Error("isolated_QA_database_required");
    const owner = new Pool({ connectionString: url });
    const runtime = new Pool({ connectionString: url, options: "-c role=bdc" });
    const dealers = [randomUUID(), randomUUID()];
    const sourceId = "qa-file";
    const makeUnit = (
      vin: string,
      stockNumber: string,
      status = "available",
      priceCents = 2090000,
    ) => ({
      vin,
      branchCode: "QA",
      stockNumber,
      year: 2024,
      make: "Mazda",
      model: "CX-5",
      condition: "used",
      priceCents,
      currency: "USD",
      mileage: 18000,
      status,
      sourceUpdatedAt: "2026-12-22T15:00:00Z",
      listingUrl: "https://example.test/car",
      photoUrls: ["https://example.test/photo.jpg"],
      photosApproved: false,
    });
    const mazda = makeUnit("1HGCM82633A004352", "QA-014");
    const honda = {
      ...makeUnit("5FNYF4H91CB041770", "QA-027", "available", 2170000),
      make: "Honda",
      model: "CR-V",
    };
    const rav4 = {
      ...makeUnit("2T3BFREV0FW123456", "QA-001", "sold", 2000000),
      make: "Toyota",
      model: "RAV4",
    };
    try {
      for (const dealerId of dealers)
        await withTenant(owner, dealerId, async (client) => {
          await client.query(
            `INSERT INTO public.tenants
        (dealer_id,dealer_name,timezone,policy_version,status,sofia_enabled,qualification_flow_enabled,qualification_signal_enabled)
        VALUES ($1,'PO-I01 QA','America/Bogota','shared_dealer_v1','active',false,false,false)`,
            [dealerId],
          );
        });
      const first = await importInventoryFeed(runtime, {
        dealerId: dealers[0],
        sourceId,
        units: [mazda, honda, rav4],
      });
      assert.deepEqual([first.inserted, first.updated, first.rejected], [3, 0, 0]);
      const repeated = await importInventoryFeed(runtime, {
        dealerId: dealers[0],
        sourceId,
        units: [mazda, honda, rav4],
      });
      assert.deepEqual([repeated.inserted, repeated.updated, repeated.unchanged], [0, 0, 3]);
      const partial = await importInventoryFeed(runtime, {
        dealerId: dealers[0],
        sourceId,
        units: [
          { ...mazda, priceCents: 2100000, sourceUpdatedAt: "2026-12-22T16:00:00Z" },
          { ...honda, vin: "bad" },
        ],
      });
      assert.deepEqual([partial.updated, partial.rejected], [1, 1]);
      const rows = await withTenant(
        runtime,
        dealers[0]!,
        async (client) =>
          (
            await client.query<{
              vin: string;
              status: string;
              price_cents: string;
              photo_urls: unknown;
              row_version: number;
            }>(
              "SELECT vin,status,price_cents,photo_urls,row_version FROM public.inventory_units ORDER BY vin",
            )
          ).rows,
      );
      assert.equal(rows.length, 3, "missing Honda/RAV4 rows remain intact");
      assert.equal(rows.find((row) => row.vin === mazda.vin)?.price_cents, "2100000");
      assert.equal(rows.find((row) => row.vin === mazda.vin)?.row_version, 2);
      assert.equal(rows.find((row) => row.vin === rav4.vin)?.status, "sold");
      assert.deepEqual(rows.find((row) => row.vin === mazda.vin)?.photo_urls, []);
      assert.equal(
        await withTenant(
          runtime,
          dealers[1]!,
          async (client) => (await client.query("SELECT 1 FROM public.inventory_units")).rowCount,
        ),
        0,
      );
      const second = await importInventoryFeed(runtime, {
        dealerId: dealers[1],
        sourceId,
        units: [mazda],
      });
      assert.equal(second.inserted, 1, "same VIN may exist independently in another dealer");
    } finally {
      await runtime.end();
      await owner.end();
    }
  },
);
