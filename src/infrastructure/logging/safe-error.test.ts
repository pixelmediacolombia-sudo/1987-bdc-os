import assert from "node:assert/strict";
import test from "node:test";
import { safeCorrelationId, safeErrorLabel } from "./safe-error";

test("error labels preserve only known diagnostic codes without private text", () => {
  const privateValue = "synthetic-private-contact-value";
  const known = Object.assign(new Error(privateValue), {
    code: "ECONNREFUSED",
    detail: privateValue,
  });
  const unknown = Object.assign(new Error(privateValue), { code: privateValue });
  assert.equal(safeErrorLabel(known), "ECONNREFUSED");
  assert.equal(safeErrorLabel(unknown), "unknown");
  assert.equal(safeErrorLabel(new DOMException(privateValue, "AbortError")), "timeout");
  assert.equal(
    JSON.stringify([safeErrorLabel(known), safeErrorLabel(unknown)]).includes(privateValue),
    false,
  );
});

test("correlation labels do not reveal provider or contact identifiers", () => {
  const value = "+15550000000";
  const correlation = safeCorrelationId(value);
  assert.match(correlation, /^[0-9a-f]{16}$/);
  assert.equal(correlation.includes(value), false);
  assert.equal(correlation, safeCorrelationId(value));
});
