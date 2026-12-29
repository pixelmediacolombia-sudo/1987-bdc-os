import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Pool } from "pg";
import { withTenant } from "@/features/identity/infrastructure/persistence/postgres/tenant-transaction";
import { importInventoryFeed } from "./import-inventory-feed";
import {
  listAvailableInventory,
  listInventorySourceHealth,
  revalidateInventoryOffer,
} from "./inventory-availability.service";

test(
  "PO-I02 blocks stale offers after price, photo, reserve, source interruption and age changes",
  {
    skip: process.env.INVENTORY_LOCAL_E2E !== "1",
  },
  async () => {
    const url = process.env.DATABASE_URL;
    if (!url?.includes("po_m02_qa_") || process.env.PGSSL !== "false")
      throw new Error("isolated_QA_database_required");
    const owner = new Pool({ connectionString: url });
    const runtime = new Pool({ connectionString: url, options: "-c role=bdc" });
    const dealerId = randomUUID(),
      otherDealerId = randomUUID(),
      sourceId = "qa-file";
    const unit = {
      vin: "1HGCM82633A004352",
      branchCode: "QA",
      stockNumber: "QA-014",
      year: 2024,
      make: "Mazda",
      model: "CX-5",
      condition: "used",
      priceCents: 2090000,
      currency: "USD",
      mileage: 18000,
      status: "available",
      sourceUpdatedAt: "2026-12-22T15:00:00Z",
      photoUrls: ["https://example.test/mazda.jpg"],
      photosApproved: true,
    };
    const other = {
      ...unit,
      vin: "5FNYF4H91CB041770",
      stockNumber: "QA-027",
      make: "Honda",
      model: "CR-V",
      priceCents: 2170000,
      photoUrls: [],
      photosApproved: false,
    };
    const sold = {
      ...unit,
      vin: "2T3BFREV0FW123456",
      stockNumber: "QA-001",
      make: "Toyota",
      model: "RAV4",
      status: "sold",
    };
    const feed = (units: unknown[], snapshotComplete = true) => ({
      dealerId,
      sourceId,
      snapshotComplete,
      units,
    });
    try {
      for (const id of [dealerId, otherDealerId])
        await withTenant(owner, id, async (client) => {
          await client.query(
            `INSERT INTO public.tenants
        (dealer_id,dealer_name,timezone,policy_version,status,sofia_enabled,qualification_flow_enabled,qualification_signal_enabled)
        VALUES ($1,'PO-I02 QA','America/Bogota','shared_dealer_v1','active',false,false,false)`,
            [id],
          );
        });
      const imported = await importInventoryFeed(runtime, feed([unit, other, sold]));
      assert.equal(imported.confirmationStatus, "confirmed");
      let available = await listAvailableInventory(runtime, dealerId);
      assert.deepEqual(available.map((item) => item.stockNumber).sort(), ["QA-014", "QA-027"]);
      assert.deepEqual(available.find((item) => item.vin === unit.vin)?.photoUrls, [
        "https://example.test/mazda.jpg",
      ]);
      const original = available.find((item) => item.vin === unit.vin)!.proof;
      assert.deepEqual(await revalidateInventoryOffer(runtime, dealerId, original), {
        valid: true,
        reasonCode: "verified",
      });
      assert.deepEqual(await revalidateInventoryOffer(runtime, otherDealerId, original), {
        valid: false,
        reasonCode: "not_found",
      });
      assert.equal(
        (await revalidateInventoryOffer(runtime, dealerId, { ...original, vin: sold.vin }))
          .reasonCode,
        "sold",
      );

      const changedPrice = {
        ...unit,
        priceCents: 2100000,
        sourceUpdatedAt: "2026-12-22T16:00:00Z",
      };
      await importInventoryFeed(runtime, feed([changedPrice, other, sold]));
      assert.equal(
        (await revalidateInventoryOffer(runtime, dealerId, original)).reasonCode,
        "price_changed",
      );
      const afterPrice = (await listAvailableInventory(runtime, dealerId)).find(
        (item) => item.vin === unit.vin,
      )!.proof;
      const changedPhoto = {
        ...changedPrice,
        photoUrls: ["https://example.test/mazda-new.jpg"],
        sourceUpdatedAt: "2026-12-22T17:00:00Z",
      };
      await importInventoryFeed(runtime, feed([changedPhoto, other, sold]));
      assert.equal(
        (await revalidateInventoryOffer(runtime, dealerId, afterPrice)).reasonCode,
        "version_changed",
      );
      available = await listAvailableInventory(runtime, dealerId);
      assert.deepEqual(available.find((item) => item.vin === unit.vin)?.photoUrls, [
        "https://example.test/mazda-new.jpg",
      ]);
      const afterPhoto = available.find((item) => item.vin === unit.vin)!.proof;

      const beforeRemoval = available.find((item) => item.vin === other.vin)!.proof;
      await importInventoryFeed(runtime, feed([changedPhoto, sold]));
      assert.equal(
        (await listAvailableInventory(runtime, dealerId)).some((item) => item.vin === other.vin),
        false,
      );
      await importInventoryFeed(runtime, feed([changedPhoto, other, sold]));
      assert.equal(
        (await listAvailableInventory(runtime, dealerId)).some((item) => item.vin === other.vin),
        true,
      );
      assert.equal(
        (await revalidateInventoryOffer(runtime, dealerId, beforeRemoval)).reasonCode,
        "version_changed",
      );

      const partial = await importInventoryFeed(
        runtime,
        feed([
          { ...changedPhoto, priceCents: 2110000, sourceUpdatedAt: "2026-12-22T18:00:00Z" },
          { ...other, vin: "bad" },
          sold,
        ]),
      );
      assert.equal(partial.confirmationStatus, "partial");
      assert.equal(
        (await revalidateInventoryOffer(runtime, dealerId, afterPhoto)).reasonCode,
        "unit_unconfirmed",
      );
      await importInventoryFeed(
        runtime,
        feed([
          { ...changedPhoto, status: "reserved", sourceUpdatedAt: "2026-12-22T19:00:00Z" },
          other,
          sold,
        ]),
      );
      assert.equal(
        (await revalidateInventoryOffer(runtime, dealerId, afterPhoto)).reasonCode,
        "reserved",
      );
      assert.equal(
        (await listAvailableInventory(runtime, dealerId)).some((item) => item.vin === unit.vin),
        false,
      );

      const otherProof = (await listAvailableInventory(runtime, dealerId)).find(
        (item) => item.vin === other.vin,
      )!.proof;
      await importInventoryFeed(runtime, {
        dealerId,
        sourceId,
        sourceStatus: "interrupted",
        units: [],
      });
      assert.equal(
        (await revalidateInventoryOffer(runtime, dealerId, otherProof)).reasonCode,
        "source_interrupted",
      );
      assert.equal((await listAvailableInventory(runtime, dealerId)).length, 0);
      assert.equal((await listInventorySourceHealth(runtime, dealerId))[0]?.status, "interrupted");

      await importInventoryFeed(
        runtime,
        feed([{ ...changedPhoto, sourceUpdatedAt: "2026-12-22T20:00:00Z" }, other, sold]),
      );
      assert.equal(
        (await revalidateInventoryOffer(runtime, dealerId, otherProof)).reasonCode,
        "version_changed",
      );
      await withTenant(owner, dealerId, async (client) => {
        await client.query(
          "UPDATE public.inventory_sources SET last_confirmed_at=now()-interval '31 minutes' WHERE tenant_id=$1",
          [dealerId],
        );
      });
      assert.equal(
        (await revalidateInventoryOffer(runtime, dealerId, otherProof)).reasonCode,
        "source_stale",
      );
      assert.equal((await listAvailableInventory(runtime, dealerId)).length, 0);
      const emptySnapshot = await importInventoryFeed(runtime, feed([]));
      assert.equal(emptySnapshot.confirmationStatus, "confirmed");
      assert.equal((await listAvailableInventory(runtime, dealerId)).length, 0);
      assert.equal(
        (await revalidateInventoryOffer(runtime, dealerId, otherProof)).reasonCode,
        "unit_unconfirmed",
      );
    } finally {
      await runtime.end();
      await owner.end();
    }
  },
);
