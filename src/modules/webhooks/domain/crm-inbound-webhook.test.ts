import assert from "node:assert/strict";
import test from "node:test";
import { crmInboundRequestHash, parseCrmInboundContactPayload } from "./crm-inbound-webhook";

test("parses the generic webhook contact contract and normalizes email", () => {
  const parsed = parseCrmInboundContactPayload({
    source: "website-form",
    externalId: "lead-42",
    contact: {
      name: "Ana Pérez",
      phone: "+1 202 555 0100",
      email: "ANA@example.test",
      preferredLanguage: "es",
    },
  });
  assert.equal(parsed.error, undefined);
  assert.deepEqual(parsed.value, {
    source: "website-form",
    externalId: "lead-42",
    contact: {
      displayName: "Ana Pérez",
      phone: "+1 202 555 0100",
      email: "ana@example.test",
      preferredLanguage: "es",
    },
  });
});

test("rejects contacts without a name and reachable address", () => {
  assert.equal(
    parseCrmInboundContactPayload({ contact: { phone: "+1 202 555 0100" } }).error,
    "El nombre del contacto es obligatorio.",
  );
  assert.equal(
    parseCrmInboundContactPayload({ contact: { name: "Ana" } }).error,
    "Incluye teléfono o correo para identificar al contacto.",
  );
});

test("hashes the normalized contact contract independently of extra JSON properties", () => {
  const first = parseCrmInboundContactPayload({
    contact: { name: "Ana", email: "ANA@example.test" },
    source: "form",
  }).value!;
  const second = parseCrmInboundContactPayload({
    ignored: true,
    source: "form",
    contact: { email: "ana@example.test", name: "Ana" },
  }).value!;
  assert.equal(crmInboundRequestHash(first), crmInboundRequestHash(second));
});
