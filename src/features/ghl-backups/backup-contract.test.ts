import assert from "node:assert/strict";
import test from "node:test";
import { checksum, inventory, validateBundle } from "./backup-contract";
import { qaBundle } from "./qa-bundle";

const dealer = "240cfecd-e850-47e6-b426-c15910375bb9";
test("QA archive preserves IDs, literal message text and deterministic integrity through JSON round trips", () => {
  const bundle = validateBundle(qaBundle(dealer), dealer),
    copy = JSON.parse(JSON.stringify(bundle));
  assert.equal(checksum(bundle), checksum(copy));
  assert.equal(inventory(bundle).totalRecords, 13);
  assert.equal(inventory(bundle).complete, true);
  assert.equal(
    copy.collections.messages.records[0].data.body,
    "Nuevo · mensaje original del cliente",
  );
  assert.equal(
    copy.collections.messages.records[1].data.body,
    "Guardar · borrador original del asesor",
  );
  copy.collections.messages.records[0].data.body = "Modified";
  assert.notEqual(checksum(bundle), checksum(copy));
});
test("partial, unavailable and unresolved origins cannot be reported as a complete backup", () => {
  const partial = qaBundle(dealer);
  partial.collections.pages.status = "unavailable";
  partial.collections.pages.sourceTotal = null;
  partial.collections.pages.records = [];
  assert.equal(inventory(validateBundle(partial, dealer)).complete, false);
  const missing = qaBundle(dealer);
  missing.collections.appointments.records[0]!.data.contactId = "missing";
  assert.equal(inventory(validateBundle(missing, dealer)).unresolvedReferences, 1);
});
test("rejects wrong dealers, mixed locations, duplicate IDs, missing collections, counts and invalid windows", () => {
  const cases = [
    (bundle: any) => {
      bundle.dealerId = "other";
    },
    (bundle: any) => {
      bundle.collections.messages.records[0].locationId = "other";
    },
    (bundle: any) => {
      bundle.collections.messages.records[1].id = bundle.collections.messages.records[0].id;
    },
    (bundle: any) => {
      delete bundle.collections.consents;
    },
    (bundle: any) => {
      bundle.collections.contacts.sourceTotal = 20;
    },
    (bundle: any) => {
      bundle.collections.contacts.from = "2027-01-01T00:00:00.000Z";
    },
    (bundle: any) => {
      bundle.collections.contacts.records[0].data.locationId = "other";
    },
    (bundle: any) => {
      bundle.kind = "real-ghl";
    },
  ];
  for (const mutate of cases) {
    const bundle = qaBundle(dealer);
    mutate(bundle);
    assert.throws(() => validateBundle(bundle, dealer));
  }
});
test("rejects connection secrets at any depth and oversized input without exposing values", () => {
  for (const key of ["access_token", "apiKey", "password", "clientSecret", "__proto__"]) {
    const bundle = qaBundle(dealer);
    bundle.collections.workflows.records[0]!.data.connection = JSON.parse(
      JSON.stringify({ [key]: "private-example" }),
    );
    assert.throws(() => validateBundle(bundle, dealer), /credenciales/);
  }
  const huge = qaBundle(dealer);
  huge.collections.messages.records[0]!.data.body = "x".repeat(2_000_001);
  assert.throws(() => validateBundle(huge, dealer), /2 MB/);
});
