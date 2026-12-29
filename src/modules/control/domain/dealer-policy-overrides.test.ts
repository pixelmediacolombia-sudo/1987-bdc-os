import assert from "node:assert/strict";
import test from "node:test";
import {
  applyDealerPolicyOverrides,
  DealerPolicyValidationError,
  normalizeDealerPolicyOverrides,
} from "./dealer-policy-overrides";
import type { PolicyPack } from "@/modules/memory/domain/hydrated-context";

const baseline: PolicyPack = {
  version: "shared_dealer_v1",
  downPayment: { min: 1000, max: 30000, currency: "USD" },
  quietHours: { enabled: false, start: null, end: null },
  humanHandoff: { enabled: true, triggers: ["stop_ai"] },
  sofia: {
    downPaymentRanges: {
      sedan: { min: 1500, max: 2000 },
      suv: { min: 2000, max: 3000 },
      "work truck": { min: 3500 },
      default: { min: 1500 },
    },
  },
};

test("dealer overrides inherit values and preserve protected policy sections", () => {
  const effective = applyDealerPolicyOverrides(baseline, { downPayment: { min: 2500 } }, 3);
  assert.equal(effective.downPayment.min, 2500);
  assert.equal(effective.downPayment.max, 30000);
  assert.equal(effective.version, "shared_dealer_v1+dealer-3");
  assert.deepEqual(effective.humanHandoff, baseline.humanHandoff);
});

test("dealer overrides reject protected groups, invalid ranges, and incomplete enabled hours", () => {
  assert.throws(
    () => normalizeDealerPolicyOverrides({ sofia: { formalAddress: false } }),
    DealerPolicyValidationError,
  );
  assert.throws(
    () => applyDealerPolicyOverrides(baseline, { downPayment: { min: 40000 } }),
    DealerPolicyValidationError,
  );
  assert.throws(
    () => applyDealerPolicyOverrides(baseline, { quietHours: { enabled: true } }),
    DealerPolicyValidationError,
  );
  for (const value of [0, -1, 1441, 1.5, "30", null]) {
    assert.throws(
      () => normalizeDealerPolicyOverrides({ responseSlaMinutes: value }),
      DealerPolicyValidationError,
    );
  }
  assert.equal(normalizeDealerPolicyOverrides({ responseSlaMinutes: 30 }).responseSlaMinutes, 30);
});

test("BDC thresholds are optional, positive integer dealer values", () => {
  assert.deepEqual(normalizeDealerPolicyOverrides({}), {});
  assert.deepEqual(
    normalizeDealerPolicyOverrides({ bdcAbandonedAfterMinutes: 45, bdcEscalateAfterMinutes: 90 }),
    {
      bdcAbandonedAfterMinutes: 45,
      bdcEscalateAfterMinutes: 90,
    },
  );
  for (const field of ["bdcAbandonedAfterMinutes", "bdcEscalateAfterMinutes"] as const) {
    for (const value of [0, -1, 10081, 1.5, "30", null]) {
      assert.throws(
        () => normalizeDealerPolicyOverrides({ [field]: value }),
        DealerPolicyValidationError,
      );
    }
  }
});

test("dealer quiet hours support overnight schedules", () => {
  const effective = applyDealerPolicyOverrides(baseline, {
    quietHours: { enabled: true, start: "22:30", end: "06:15" },
  });
  assert.equal(effective.quietHours.start, "22:30");
  assert.equal(effective.quietHours.end, "06:15");
});

test("dealer vehicle ranges include named Other categories and preserve Sofia knowledge", () => {
  const effective = applyDealerPolicyOverrides(baseline, {
    vehicleDownPayments: {
      sedan: { min: 1800, target: 2500 },
      other: [{ name: "Carro de lujo", min: 6000, target: 8500 }],
    },
  });
  assert.deepEqual(effective.sofia?.downPaymentRanges.sedan, { min: 1800, max: 2500 });
  assert.deepEqual(effective.sofia?.downPaymentRanges["carro de lujo"], { min: 6000, max: 8500 });
});

test("dealer vehicle overrides do not inherit another category or a shared minimum", () => {
  const baselineWithoutFinancialDefaults: PolicyPack = {
    ...baseline,
    downPayment: { min: null, max: null, currency: "USD" },
    sofia: { downPaymentRanges: {} },
  };
  const effective = applyDealerPolicyOverrides(baselineWithoutFinancialDefaults, {
    vehicleDownPayments: { suv: { min: 4200 } },
  });
  assert.deepEqual(effective.sofia?.downPaymentRanges, { suv: { min: 4200 } });
});

test("dealer vehicle category names reject duplicates, reserved names, and invalid targets", () => {
  assert.throws(
    () =>
      normalizeDealerPolicyOverrides({
        vehicleDownPayments: {
          other: [
            { name: "Camión", min: 2000 },
            { name: "camion", min: 3000 },
          ],
        },
      }),
    DealerPolicyValidationError,
  );
  assert.throws(
    () =>
      normalizeDealerPolicyOverrides({
        vehicleDownPayments: { other: [{ name: "SUV", min: 2000 }] },
      }),
    DealerPolicyValidationError,
  );
  assert.throws(
    () =>
      normalizeDealerPolicyOverrides({
        vehicleDownPayments: { other: [{ name: "Camión", min: 5000, target: 4000 }] },
      }),
    DealerPolicyValidationError,
  );
});
