import assert from "node:assert/strict";
import test from "node:test";
import { parseInventoryFeed, parseInventoryUnit } from "./inventory-contract";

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
  photoUrls: ["https://example.test/qa.jpg"],
};

test("PO-I01 accepts only approved photos and validated unit facts", () => {
  assert.deepEqual(parseInventoryUnit(unit).unit?.photoUrls, []);
  assert.deepEqual(parseInventoryUnit({ ...unit, photosApproved: true }).unit?.photoUrls, [
    "https://example.test/qa.jpg",
  ]);
  assert.equal(
    parseInventoryUnit({ ...unit, listingUrl: "http://example.test/car" }).error,
    "invalid_listing_url",
  );
  assert.equal(parseInventoryUnit({ ...unit, vin: "QA-014" }).error, "invalid_vin");
});

test("PO-I01 rejects only the bad rows and duplicate VINs within a feed", () => {
  const parsed = parseInventoryFeed({
    dealerId: "11111111-1111-4111-8111-111111111111",
    sourceId: "qa-file",
    units: [unit, { ...unit, stockNumber: "QA-027" }, { ...unit, vin: "bad" }],
  });
  assert.equal(parsed.units.length, 1);
  assert.deepEqual(
    parsed.errors.map((error) => error.code),
    ["duplicate_vin_in_feed", "invalid_vin"],
  );
});
