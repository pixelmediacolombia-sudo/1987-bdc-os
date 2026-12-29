import assert from "node:assert/strict";
import test from "node:test";
import { evaluateInventoryAvailability, parseInventoryOfferProof } from "./inventory-availability";

const now = new Date("2026-12-22T17:00:00Z");
const base = {
  status: "available",
  rowVersion: 2,
  confirmedVersion: 2,
  sourceState: "active",
  sourceConfirmedAt: new Date("2026-12-22T16:30:00Z"),
  now,
};

test("PO-I02 accepts a confirmation at 30 minutes and blocks it after 30 minutes", () => {
  assert.equal(evaluateInventoryAvailability(base), "verified");
  assert.equal(
    evaluateInventoryAvailability({ ...base, now: new Date("2026-12-22T17:00:01Z") }),
    "source_stale",
  );
});

test("PO-I02 blocks changed units, interrupted sources and unavailable stock", () => {
  assert.equal(evaluateInventoryAvailability({ ...base, confirmedVersion: 1 }), "unit_unconfirmed");
  assert.equal(
    evaluateInventoryAvailability({ ...base, sourceState: "interrupted" }),
    "source_interrupted",
  );
  assert.equal(evaluateInventoryAvailability({ ...base, status: "reserved" }), "reserved");
  assert.equal(evaluateInventoryAvailability({ ...base, status: "sold" }), "sold");
  assert.equal(
    parseInventoryOfferProof({
      vin: "1HGCM82633A004352",
      sourceId: "qa-file",
      priceCents: 2090000,
      currency: "USD",
      rowVersion: 1,
    })?.rowVersion,
    1,
  );
  assert.equal(
    parseInventoryOfferProof({
      vin: "bad",
      sourceId: "qa-file",
      priceCents: 2090000,
      currency: "USD",
      rowVersion: 1,
    }),
    undefined,
  );
});
