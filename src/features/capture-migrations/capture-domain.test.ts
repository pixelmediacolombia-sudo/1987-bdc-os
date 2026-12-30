import assert from "node:assert/strict";
import test from "node:test";
import { captureQa } from "./capture-qa";
import { fingerprint, inventoryPlan, normalizeCapture, parseInventory } from "./capture-domain";

const tenant = "240cfecd-e850-47e6-b426-c15910375bb9";
const command = () => ({
  requestId: "qa-capture-1",
  formId: "form-vehicle",
  pageId: "page-vehicle",
  values: {
    full_name: "Comprador sintético",
    email_address: "buyer@example.test",
    vehicle_interest: "VIN QA alternativo",
  },
  processingAccepted: true,
  marketingAccepted: false,
});

test("APX-G09 inventories two forms and a page without external actions", () => {
  const bundle = parseInventory(captureQa(tenant), tenant);
  assert.deepEqual(inventoryPlan(bundle), {
    checksum: fingerprint(bundle),
    canRegister: true,
    issues: [],
    forms: 2,
    pages: 1,
    activeAssets: 3,
    externalActions: 0,
  });
});
test("APX-G09 rejects foreign tenants, real URLs, secrets and executable input", () => {
  const mutations = [
    (bundle: any) => {
      bundle.tenantId = "foreign";
    },
    (bundle: any) => {
      bundle.scope = "production";
    },
    (bundle: any) => {
      bundle.assets[0].sourceUrl = "https://example.com";
    },
    (bundle: any) => {
      bundle.assets[0].sourceUrl = "https://token:secret@qa.invalid";
    },
    (bundle: any) => {
      bundle.assets[0].alternativeUrl = "javascript:alert(1)";
    },
    (bundle: any) => {
      bundle.assets[0].sourceUrl += "?token=secret";
    },
    (bundle: any) => {
      bundle.accessToken = "not-accepted";
    },
    (bundle: any) => {
      bundle.assets[0].html = "<script>ignored</script>";
    },
  ];
  for (const mutate of mutations) {
    const bundle = captureQa(tenant);
    mutate(bundle);
    assert.throws(() => parseInventory(bundle, tenant));
  }
});
test("APX-G09 rejects duplicate source IDs, lossy field mappings and foreign page references", () => {
  const mutations = [
    (bundle: any) => {
      bundle.assets[1].id = bundle.assets[0].id;
    },
    (bundle: any) => {
      bundle.assets[0].fields[1].target = "fullName";
    },
    (bundle: any) => {
      bundle.assets[0].fields[0].key = "constructor";
    },
    (bundle: any) => {
      bundle.assets[2].formId = "missing";
    },
    (bundle: any) => {
      bundle.assets[0].inUse = false;
    },
  ];
  for (const mutate of mutations) {
    const bundle = captureQa(tenant);
    mutate(bundle);
    assert.throws(() => parseInventory(bundle, tenant));
  }
});
test("APX-G09 blocks changes to required fields and consent notices in the alternative", () => {
  const bundle = captureQa(tenant);
  bundle.assets[0]!.fields[0]!.alternativeRequired = false;
  bundle.assets[0]!.consent!.alternativeMarketingText = "Different scope";
  const plan = inventoryPlan(parseInventory(bundle, tenant));
  assert.equal(plan.canRegister, false);
  assert.deepEqual(
    plan.issues.map((issue) => issue.code),
    ["required_field_changed", "consent_changed"],
  );
  assert.equal(normalizeCapture(bundle, command()).matched, false);
});
test("APX-G09 preserves all fields, page origin and refusal of optional marketing", () => {
  const result = normalizeCapture(captureQa(tenant), command());
  assert.equal(result.matched, true);
  assert.deepEqual(result.original, command().values);
  assert.equal(result.normalized.fields.interest, "VIN QA alternativo");
  assert.equal(result.normalized.consent.marketingAccepted, false);
  assert.equal(result.alternative.consent.marketingAccepted, false);
  assert.equal(result.normalized.sourcePageId, "page-vehicle");
  assert.deepEqual(result.comparison, { fieldsMatch: true, consentMatch: true, originMatch: true });
});
test("APX-G09 needs explicit treatment consent, a valid page and original required fields", () => {
  const mutations = [
    (capture: any) => {
      capture.processingAccepted = false;
    },
    (capture: any) => {
      capture.marketingAccepted = "yes";
    },
    (capture: any) => {
      capture.pageId = "foreign-page";
    },
    (capture: any) => {
      capture.formId = "form-visit";
    },
    (capture: any) => {
      delete capture.values.full_name;
    },
    (capture: any) => {
      capture.values.email_address = "invalid";
    },
    (capture: any) => {
      capture.values.phone_extra = "+15550100";
    },
  ];
  for (const mutate of mutations) {
    const capture = command();
    mutate(capture);
    assert.throws(() => normalizeCapture(captureQa(tenant), capture));
  }
});
test("APX-G09 fingerprints ignore property order but detect changed consent and source", () => {
  const bundle = captureQa(tenant);
  const first = normalizeCapture(bundle, command()).fingerprint;
  assert.equal(
    first,
    normalizeCapture(bundle, {
      ...command(),
      values: {
        email_address: "buyer@example.test",
        vehicle_interest: "VIN QA alternativo",
        full_name: "Comprador sintético",
      },
    }).fingerprint,
  );
  assert.notEqual(
    first,
    normalizeCapture(bundle, { ...command(), marketingAccepted: true }).fingerprint,
  );
  assert.notEqual(first, normalizeCapture(bundle, { ...command(), pageId: null }).fingerprint);
});

test("APX-G09 keeps original whitespace and explicit empty optional fields alongside normalized values", () => {
  const raw = {
    ...command(),
    values: {
      full_name: "  Comprador QA  ",
      email_address: "buyer@example.test",
      vehicle_interest: "",
    },
  };
  const result = normalizeCapture(captureQa(tenant), raw);
  assert.equal(result.original.full_name, "  Comprador QA  ");
  assert.equal(result.original.vehicle_interest, "");
  assert.equal(result.normalized.fields.fullName, "Comprador QA");
  assert.equal(result.normalized.fields.interest, undefined);
  assert.notEqual(
    result.fingerprint,
    normalizeCapture(captureQa(tenant), {
      ...raw,
      values: { ...raw.values, full_name: "Comprador QA" },
    }).fingerprint,
  );
});
