import type { PolicyPack } from "@/modules/memory/domain/hydrated-context";

export type DealerPolicyOverrides = {
  commercialQualification?: { requireBdcReview?: boolean };
  downPayment?: { min?: number | null; max?: number | null };
  vehicleDownPayments?: {
    sedan?: { min?: number | null; target?: number | null };
    suv?: { min?: number | null; target?: number | null };
    truck?: { min?: number | null; target?: number | null };
    other?: Array<{ name: string; min: number; target?: number | null }>;
  };
  quietHours?: { enabled?: boolean; start?: string | null; end?: string | null };
  responseSlaMinutes?: number;
  bdcAbandonedAfterMinutes?: number;
  bdcEscalateAfterMinutes?: number;
};

export type ActiveDealerPolicyOverride = {
  version: number;
  basePolicyVersion: string;
  overrides: DealerPolicyOverrides;
};

const ALLOWED_ROOT_KEYS = new Set([
  "downPayment",
  "vehicleDownPayments",
  "quietHours",
  "responseSlaMinutes",
  "bdcAbandonedAfterMinutes",
  "bdcEscalateAfterMinutes",
  "commercialQualification",
]);
const TIME_PATTERN = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const MAX_DOWN_PAYMENT_USD = 100_000;
const VEHICLE_KEYS = new Set(["sedan", "suv", "truck", "other"]);
const RESERVED_CATEGORY_KEYS = new Set([
  "default",
  "sedan",
  "suv",
  "truck",
  "work truck",
  "van",
  "sport",
  "luxury",
  "other",
]);

export class DealerPolicyValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DealerPolicyValidationError";
  }
}

export function normalizeDealerPolicyOverrides(input: unknown): DealerPolicyOverrides {
  if (!isRecord(input)) throw new DealerPolicyValidationError("La política debe ser un objeto.");
  for (const key of Object.keys(input)) {
    if (!ALLOWED_ROOT_KEYS.has(key))
      throw new DealerPolicyValidationError("No se permite sobrescribir la regla " + key + ".");
  }
  const normalized: DealerPolicyOverrides = {};
  if (input.commercialQualification !== undefined) {
    if (
      !isRecord(input.commercialQualification) ||
      Object.keys(input.commercialQualification).some((key) => key !== "requireBdcReview") ||
      typeof input.commercialQualification.requireBdcReview !== "boolean"
    ) {
      throw new DealerPolicyValidationError(
        "La revisión BDC debe indicarse como activa o inactiva.",
      );
    }
    normalized.commercialQualification = {
      requireBdcReview: input.commercialQualification.requireBdcReview,
    };
  }
  if (input.responseSlaMinutes !== undefined) {
    if (
      !Number.isInteger(input.responseSlaMinutes) ||
      (input.responseSlaMinutes as number) < 1 ||
      (input.responseSlaMinutes as number) > 1440
    ) {
      throw new DealerPolicyValidationError(
        "El plazo de respuesta debe estar entre 1 y 1440 minutos.",
      );
    }
    normalized.responseSlaMinutes = input.responseSlaMinutes as number;
  }
  for (const [key, label] of [
    ["bdcAbandonedAfterMinutes", "abandono"],
    ["bdcEscalateAfterMinutes", "escalación"],
  ] as const) {
    if (input[key] === undefined) continue;
    if (
      !Number.isInteger(input[key]) ||
      (input[key] as number) < 1 ||
      (input[key] as number) > 10080
    ) {
      throw new DealerPolicyValidationError(
        "El umbral de " + label + " debe estar entre 1 y 10080 minutos.",
      );
    }
    normalized[key] = input[key] as number;
  }
  if (input.vehicleDownPayments !== undefined) {
    if (!isRecord(input.vehicleDownPayments))
      throw new DealerPolicyValidationError("Los rangos por vehículo no son válidos.");
    for (const key of Object.keys(input.vehicleDownPayments)) {
      if (!VEHICLE_KEYS.has(key))
        throw new DealerPolicyValidationError("No se permite modificar la categoría " + key + ".");
    }
    const vehicleDownPayments: NonNullable<DealerPolicyOverrides["vehicleDownPayments"]> = {};
    for (const key of ["sedan", "suv", "truck"] as const) {
      const raw = input.vehicleDownPayments[key];
      if (raw === undefined) continue;
      if (!isRecord(raw))
        throw new DealerPolicyValidationError(
          "El rango de " + vehicleLabel(key) + " no es válido.",
        );
      for (const field of Object.keys(raw)) {
        if (field !== "min" && field !== "target")
          throw new DealerPolicyValidationError(
            "Solo puedes configurar mínimo y objetivo para " + vehicleLabel(key) + ".",
          );
      }
      const range: { min?: number | null; target?: number | null } = {};
      for (const field of ["min", "target"] as const) {
        if (!Object.hasOwn(raw, field)) continue;
        const value = raw[field];
        if (
          value !== null &&
          (typeof value !== "number" ||
            !Number.isFinite(value) ||
            value < 0 ||
            value > MAX_DOWN_PAYMENT_USD)
        ) {
          throw new DealerPolicyValidationError(
            "Los montos de enganche deben estar entre 0 y " +
              MAX_DOWN_PAYMENT_USD.toLocaleString("en-US") +
              " USD.",
          );
        }
        range[field] = value as number | null;
      }
      if (
        typeof range.min === "number" &&
        typeof range.target === "number" &&
        range.min > range.target
      ) {
        throw new DealerPolicyValidationError(
          "El mínimo no puede superar el objetivo de " + vehicleLabel(key) + ".",
        );
      }
      if (Object.keys(range).length) vehicleDownPayments[key] = range;
    }
    if (input.vehicleDownPayments.other !== undefined) {
      if (
        !Array.isArray(input.vehicleDownPayments.other) ||
        input.vehicleDownPayments.other.length > 12
      ) {
        throw new DealerPolicyValidationError("Agrega hasta 12 categorías personalizadas.");
      }
      const names = new Set<string>();
      vehicleDownPayments.other = input.vehicleDownPayments.other.map((entry) => {
        if (!isRecord(entry) || typeof entry.name !== "string")
          throw new DealerPolicyValidationError("Cada categoría Otro necesita un nombre.");
        const name = entry.name.trim().replace(/\s+/g, " ");
        const key = normalizeVehicleCategoryKey(name);
        if (name.length < 2 || name.length > 60 || !/[\p{L}]/u.test(name))
          throw new DealerPolicyValidationError(
            "El nombre de cada categoría debe tener entre 2 y 60 caracteres.",
          );
        if (RESERVED_CATEGORY_KEYS.has(key))
          throw new DealerPolicyValidationError(
            "Ese nombre ya corresponde a una categoría del sistema.",
          );
        if (names.has(key))
          throw new DealerPolicyValidationError("No repitas nombres de categorías personalizadas.");
        names.add(key);
        for (const field of Object.keys(entry)) {
          if (field !== "name" && field !== "min" && field !== "target")
            throw new DealerPolicyValidationError(
              "Cada categoría personalizada solo admite nombre, mínimo y objetivo.",
            );
        }
        if (
          typeof entry.min !== "number" ||
          !Number.isFinite(entry.min) ||
          entry.min < 0 ||
          entry.min > MAX_DOWN_PAYMENT_USD
        ) {
          throw new DealerPolicyValidationError(
            "Define un mínimo entre 0 y " +
              MAX_DOWN_PAYMENT_USD.toLocaleString("en-US") +
              " USD para " +
              name +
              ".",
          );
        }
        if (
          entry.target !== undefined &&
          entry.target !== null &&
          (typeof entry.target !== "number" ||
            !Number.isFinite(entry.target) ||
            entry.target < entry.min ||
            entry.target > MAX_DOWN_PAYMENT_USD)
        ) {
          throw new DealerPolicyValidationError(
            "El objetivo de " + name + " debe ser igual o mayor que su mínimo.",
          );
        }
        return {
          name,
          min: entry.min,
          ...(entry.target === undefined ? {} : { target: entry.target as number | null }),
        };
      });
    }
    if (Object.keys(vehicleDownPayments).length)
      normalized.vehicleDownPayments = vehicleDownPayments;
  }
  if (input.downPayment !== undefined) {
    if (!isRecord(input.downPayment))
      throw new DealerPolicyValidationError("La regla de enganche no es válida.");
    for (const key of Object.keys(input.downPayment)) {
      if (key !== "min" && key !== "max")
        throw new DealerPolicyValidationError(
          "No se permite sobrescribir downPayment." + key + ".",
        );
    }
    const downPayment: NonNullable<DealerPolicyOverrides["downPayment"]> = {};
    for (const key of ["min", "max"] as const) {
      if (!Object.hasOwn(input.downPayment, key)) continue;
      const value = input.downPayment[key];
      if (
        value !== null &&
        (typeof value !== "number" ||
          !Number.isFinite(value) ||
          value < 0 ||
          value > MAX_DOWN_PAYMENT_USD)
      ) {
        throw new DealerPolicyValidationError(
          "El " +
            (key === "min" ? "mínimo" : "máximo") +
            " del enganche debe estar entre 0 y " +
            MAX_DOWN_PAYMENT_USD.toLocaleString("en-US") +
            " USD.",
        );
      }
      downPayment[key] = value as number | null;
    }
    if (
      typeof downPayment.min === "number" &&
      typeof downPayment.max === "number" &&
      downPayment.min > downPayment.max
    ) {
      throw new DealerPolicyValidationError("El mínimo del enganche no puede superar el máximo.");
    }
    if (Object.keys(downPayment).length) normalized.downPayment = downPayment;
  }
  if (input.quietHours !== undefined) {
    if (!isRecord(input.quietHours))
      throw new DealerPolicyValidationError("El horario silencioso no es válido.");
    for (const key of Object.keys(input.quietHours)) {
      if (key !== "enabled" && key !== "start" && key !== "end")
        throw new DealerPolicyValidationError("No se permite sobrescribir quietHours." + key + ".");
    }
    const quietHours: NonNullable<DealerPolicyOverrides["quietHours"]> = {};
    if (Object.hasOwn(input.quietHours, "enabled")) {
      if (typeof input.quietHours.enabled !== "boolean")
        throw new DealerPolicyValidationError("Indica si el horario silencioso está activo.");
      quietHours.enabled = input.quietHours.enabled;
    }
    for (const key of ["start", "end"] as const) {
      if (!Object.hasOwn(input.quietHours, key)) continue;
      const value = input.quietHours[key];
      if (value !== null && (typeof value !== "string" || !TIME_PATTERN.test(value))) {
        throw new DealerPolicyValidationError("Las horas deben usar el formato HH:mm.");
      }
      quietHours[key] = value as string | null;
    }
    if (Object.keys(quietHours).length) normalized.quietHours = quietHours;
  }
  return normalized;
}

export function applyDealerPolicyOverrides(
  baseline: PolicyPack,
  input: unknown,
  version?: number,
): PolicyPack {
  const overrides = normalizeDealerPolicyOverrides(input);
  const downPayment = {
    ...baseline.downPayment,
    ...(overrides.downPayment?.min === undefined || overrides.downPayment.min === null
      ? {}
      : { min: overrides.downPayment.min }),
    ...(overrides.downPayment?.max === undefined || overrides.downPayment.max === null
      ? {}
      : { max: overrides.downPayment.max }),
  };
  const quietHours = {
    ...baseline.quietHours,
    ...(overrides.quietHours?.enabled === undefined
      ? {}
      : { enabled: overrides.quietHours.enabled }),
    ...(overrides.quietHours?.start === undefined || overrides.quietHours.start === null
      ? {}
      : { start: overrides.quietHours.start }),
    ...(overrides.quietHours?.end === undefined || overrides.quietHours.end === null
      ? {}
      : { end: overrides.quietHours.end }),
  };
  if (downPayment.min !== null && downPayment.max !== null && downPayment.min > downPayment.max) {
    throw new DealerPolicyValidationError(
      "El mínimo del enganche no puede superar el máximo efectivo.",
    );
  }
  if (quietHours.enabled) {
    if (!quietHours.start || !quietHours.end)
      throw new DealerPolicyValidationError(
        "Define la hora de inicio y fin para activar el horario silencioso.",
      );
    if (!TIME_PATTERN.test(quietHours.start) || !TIME_PATTERN.test(quietHours.end))
      throw new DealerPolicyValidationError("Las horas deben usar el formato HH:mm.");
    if (quietHours.start === quietHours.end)
      throw new DealerPolicyValidationError(
        "La hora de inicio y fin del horario silencioso deben ser distintas.",
      );
  }
  const baselineRanges = baseline.sofia?.downPaymentRanges ?? {};
  const ranges: NonNullable<NonNullable<PolicyPack["sofia"]>["downPaymentRanges"]> = {
    ...baselineRanges,
  };
  for (const key of ["sedan", "suv", "truck"] as const) {
    const override = overrides.vehicleDownPayments?.[key];
    if (!override) continue;
    const baselineKey = key === "truck" ? "work truck" : key;
    const current = ranges[baselineKey] ?? {};
    ranges[baselineKey] = {
      ...current,
      ...(override.min === undefined || override.min === null ? {} : { min: override.min }),
      ...(override.target === undefined
        ? {}
        : override.target === null
          ? {}
          : { max: override.target }),
    };
  }
  for (const custom of overrides.vehicleDownPayments?.other ?? []) {
    const key = normalizeVehicleCategoryKey(custom.name);
    const current = ranges[key] ?? {};
    ranges[key] = {
      ...current,
      min: custom.min,
      ...(custom.target == null ? {} : { max: custom.target }),
    };
  }
  for (const [category, range] of Object.entries(ranges)) {
    if (range.min !== undefined && range.max !== undefined && range.min > range.max) {
      throw new DealerPolicyValidationError(
        "El mínimo de " + category + " no puede superar su objetivo.",
      );
    }
  }
  const sofia = baseline.sofia ? { ...baseline.sofia, downPaymentRanges: ranges } : undefined;
  return {
    ...baseline,
    version: version ? baseline.version + "+dealer-" + version : baseline.version,
    commercialQualification: {
      requireBdcReview:
        overrides.commercialQualification?.requireBdcReview ??
        baseline.commercialQualification?.requireBdcReview ??
        true,
    },
    downPayment,
    quietHours,
    ...(sofia ? { sofia } : {}),
  };
}

export function normalizeVehicleCategoryKey(value: string): string {
  return value
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function vehicleLabel(key: "sedan" | "suv" | "truck"): string {
  return key === "sedan" ? "sedán" : key === "suv" ? "SUV" : "troca";
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}
