import { createHash } from "node:crypto";

export class CaptureError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

export type CaptureField = {
  key: string;
  target: "fullName" | "email" | "phone" | "interest";
  label: string;
  required: boolean;
  alternativeRequired: boolean;
};
export type CaptureAsset = {
  id: string;
  name: string;
  kind: "form" | "page";
  inUse: boolean;
  sourceUrl: string;
  alternativeUrl: string;
  formId: string | null;
  fields: CaptureField[];
  consent: {
    processingText: string;
    marketingText: string;
    policyUrl: string;
    alternativeProcessingText: string;
    alternativeMarketingText: string;
    alternativePolicyUrl: string;
  } | null;
};
export type CaptureInventory = {
  schema: "hgs_capture_qa_v1";
  scope: "qa_only";
  tenantId: string;
  locationId: string;
  locationName: string;
  assets: CaptureAsset[];
};

export function object(value: unknown, keys: string[]): Record<string, any> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new CaptureError("Revisa el objeto de la operación.");
  const data = value as Record<string, any>;
  if (Object.keys(data).some((key) => !keys.includes(key)))
    throw new CaptureError(
      "Hay campos desconocidos. No incluyas credenciales ni código ejecutable.",
    );
  return data;
}

export function text(value: unknown, maximum = 200): string {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > maximum ||
    /[\u0000-\u001f]/.test(value)
  )
    throw new CaptureError("Revisa los textos y sus límites.");
  return value.trim();
}

function identifier(value: unknown): string {
  const id = text(value, 80);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(id))
    throw new CaptureError("Identificador de origen inválido.");
  return id;
}

function qaUrl(value: unknown): string {
  const input = text(value, 300);
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new CaptureError("Indica una URL QA HTTPS válida.");
  }
  if (
    url.protocol !== "https:" ||
    !url.hostname.endsWith(".invalid") ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.port
  )
    throw new CaptureError(
      "El ensayo solo admite URLs HTTPS .invalid sin credenciales ni parámetros.",
    );
  return url.toString();
}

export function fingerprint(value: unknown): string {
  const canonical = (item: any): any => {
    if (Array.isArray(item)) return item.map(canonical);
    if (item && typeof item === "object")
      return Object.fromEntries(
        Object.keys(item)
          .sort()
          .map((key) => [key, canonical(item[key])]),
      );
    return item;
  };
  return createHash("sha256")
    .update(JSON.stringify(canonical(value)))
    .digest("hex");
}

export function parseInventory(value: unknown, tenant: string): CaptureInventory {
  if (JSON.stringify(value)?.length > 100000)
    throw new CaptureError("El inventario QA supera 100 KB.");
  const input = object(value, [
    "schema",
    "scope",
    "tenantId",
    "locationId",
    "locationName",
    "assets",
  ]);
  if (
    input.schema !== "hgs_capture_qa_v1" ||
    input.scope !== "qa_only" ||
    input.tenantId !== tenant
  )
    throw new CaptureError("El inventario debe ser QA y pertenecer a este dealer.");
  if (!Array.isArray(input.assets) || input.assets.length < 1 || input.assets.length > 30)
    throw new CaptureError("Incluye entre 1 y 30 activos QA.");
  const assets: CaptureAsset[] = input.assets.map((item: unknown) => {
    const asset = object(item, [
      "id",
      "name",
      "kind",
      "inUse",
      "sourceUrl",
      "alternativeUrl",
      "formId",
      "fields",
      "consent",
    ]);
    if (
      !["form", "page"].includes(asset.kind) ||
      typeof asset.inUse !== "boolean" ||
      !Array.isArray(asset.fields)
    )
      throw new CaptureError("Revisa el tipo, uso y campos del activo.");
    const fields: CaptureField[] = asset.fields.map((item: unknown) => {
      const field = object(item, ["key", "target", "label", "required", "alternativeRequired"]);
      if (
        !["fullName", "email", "phone", "interest"].includes(field.target) ||
        typeof field.required !== "boolean" ||
        typeof field.alternativeRequired !== "boolean"
      )
        throw new CaptureError("Revisa el mapeo y obligatoriedad de los campos.");
      const key = identifier(field.key);
      if (["__proto__", "constructor", "prototype"].includes(key))
        throw new CaptureError("Clave reservada.");
      return {
        key,
        target: field.target,
        label: text(field.label, 120),
        required: field.required,
        alternativeRequired: field.alternativeRequired,
      };
    });
    if (
      fields.length > 4 ||
      new Set(fields.map((f) => f.key)).size !== fields.length ||
      new Set(fields.map((f) => f.target)).size !== fields.length
    )
      throw new CaptureError("No se permiten campos repetidos ni destinos que sobrescriban datos.");
    let consent: CaptureAsset["consent"] = null;
    if (asset.kind === "form") {
      if (
        asset.formId !== null ||
        !fields.some((f) => f.target === "fullName" && f.required) ||
        !fields.some((f) => ["email", "phone"].includes(f.target) && f.required)
      )
        throw new CaptureError(
          "Cada formulario requiere nombre y un contacto; no puede enlazar otro formulario.",
        );
      const c = object(asset.consent, [
        "processingText",
        "marketingText",
        "policyUrl",
        "alternativeProcessingText",
        "alternativeMarketingText",
        "alternativePolicyUrl",
      ]);
      consent = {
        processingText: text(c.processingText, 1000),
        marketingText: text(c.marketingText, 1000),
        policyUrl: qaUrl(c.policyUrl),
        alternativeProcessingText: text(c.alternativeProcessingText, 1000),
        alternativeMarketingText: text(c.alternativeMarketingText, 1000),
        alternativePolicyUrl: qaUrl(c.alternativePolicyUrl),
      };
    } else if (fields.length || asset.consent !== null || typeof asset.formId !== "string") {
      throw new CaptureError(
        "Cada página enlaza un formulario; sus campos y consentimiento se definen allí.",
      );
    }
    return {
      id: identifier(asset.id),
      name: text(asset.name, 160),
      kind: asset.kind,
      inUse: asset.inUse,
      sourceUrl: qaUrl(asset.sourceUrl),
      alternativeUrl: qaUrl(asset.alternativeUrl),
      formId: asset.kind === "page" ? identifier(asset.formId) : null,
      fields,
      consent,
    };
  });
  if (new Set(assets.map((a) => a.id)).size !== assets.length)
    throw new CaptureError("Hay activos con el mismo ID.");
  for (const page of assets.filter((a) => a.kind === "page")) {
    const form = assets.find((a) => a.id === page.formId && a.kind === "form");
    if (!form || (page.inUse && !form.inUse))
      throw new CaptureError(
        "La página activa necesita un formulario activo del mismo inventario.",
      );
  }
  return {
    schema: "hgs_capture_qa_v1",
    scope: "qa_only",
    tenantId: tenant,
    locationId: identifier(input.locationId),
    locationName: text(input.locationName, 160),
    assets,
  };
}

export function inventoryPlan(bundle: CaptureInventory) {
  const issues: { assetId: string; code: string }[] = [];
  for (const asset of bundle.assets.filter((a) => a.inUse && a.kind === "form")) {
    if (asset.fields.some((f) => f.required !== f.alternativeRequired))
      issues.push({ assetId: asset.id, code: "required_field_changed" });
    const c = asset.consent!;
    if (
      c.processingText !== c.alternativeProcessingText ||
      c.marketingText !== c.alternativeMarketingText ||
      c.policyUrl !== c.alternativePolicyUrl
    )
      issues.push({ assetId: asset.id, code: "consent_changed" });
  }
  if (!bundle.assets.some((a) => a.inUse && a.kind === "form"))
    issues.push({ assetId: "inventory", code: "no_active_form" });
  return {
    checksum: fingerprint(bundle),
    canRegister: issues.length === 0,
    issues,
    forms: bundle.assets.filter((a) => a.kind === "form").length,
    pages: bundle.assets.filter((a) => a.kind === "page").length,
    activeAssets: bundle.assets.filter((a) => a.inUse).length,
    externalActions: 0,
  };
}

export function normalizeCapture(bundle: CaptureInventory, value: unknown) {
  const input = object(value, [
    "requestId",
    "formId",
    "pageId",
    "values",
    "processingAccepted",
    "marketingAccepted",
  ]);
  const requestId = identifier(input.requestId);
  const form = bundle.assets.find((a) => a.kind === "form" && a.inUse && a.id === input.formId);
  if (!form || input.processingAccepted !== true || typeof input.marketingAccepted !== "boolean")
    throw new CaptureError(
      "Selecciona un formulario activo y confirma el consentimiento de tratamiento; marketing es opcional.",
    );
  const page =
    input.pageId === null
      ? null
      : bundle.assets.find(
          (a) => a.kind === "page" && a.inUse && a.id === input.pageId && a.formId === form.id,
        );
  if (input.pageId !== null && !page)
    throw new CaptureError("La página no corresponde al formulario activo.");
  const values = object(
    input.values,
    form.fields.map((f) => f.key),
  );
  const mapped: Record<string, string> = {};
  const original: Record<string, string> = {};
  for (const field of form.fields) {
    const value = values[field.key];
    if (typeof value === "string") original[field.key] = value;
    if (value === undefined || value === "") {
      if (field.required)
        throw new CaptureError("Falta un campo obligatorio del formulario de origen.");
      continue;
    }
    const result = text(value, field.target === "interest" ? 500 : 160);
    if (field.target === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(result))
      throw new CaptureError("Revisa el correo de prueba.");
    if (field.target === "phone" && !/^\+?[0-9 ()-]{7,30}$/.test(result))
      throw new CaptureError("Revisa el teléfono de prueba.");
    mapped[field.target] = result;
  }
  const consent = {
    processingAccepted: true,
    marketingAccepted: input.marketingAccepted,
    processingText: form.consent!.processingText,
    marketingText: form.consent!.marketingText,
    policyUrl: form.consent!.policyUrl,
  };
  const normalized = {
    fields: mapped,
    consent,
    sourceFormId: form.id,
    sourcePageId: page?.id ?? null,
    sourceUrl: page?.sourceUrl ?? form.sourceUrl,
    alternativeUrl: page?.alternativeUrl ?? form.alternativeUrl,
  };
  const alternative = {
    fields: Object.fromEntries(
      form.fields
        .filter((field) => mapped[field.target] !== undefined)
        .map((field) => [field.target, mapped[field.target]]),
    ),
    consent: {
      ...consent,
      processingText: form.consent!.alternativeProcessingText,
      marketingText: form.consent!.alternativeMarketingText,
      policyUrl: form.consent!.alternativePolicyUrl,
    },
    sourceFormId: form.id,
    sourcePageId: page?.id ?? null,
    sourceUrl: normalized.sourceUrl,
    alternativeUrl: normalized.alternativeUrl,
  };
  const comparison = {
    fieldsMatch: fingerprint(normalized.fields) === fingerprint(alternative.fields),
    consentMatch: fingerprint(consent) === fingerprint(alternative.consent),
    originMatch:
      normalized.sourceFormId === alternative.sourceFormId &&
      normalized.sourcePageId === alternative.sourcePageId &&
      normalized.sourceUrl === alternative.sourceUrl,
  };
  return {
    requestId,
    original,
    alternative,
    normalized,
    comparison,
    fingerprint: fingerprint({ original, normalized }),
    matched: Object.values(comparison).every(Boolean),
    externalActions: 0,
  };
}
