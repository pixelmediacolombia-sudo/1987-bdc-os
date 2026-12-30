import type { CaptureAsset, CaptureInventory } from "./capture-domain";

export function captureQa(tenantId: string, locationId = "qa-g09-permanent"): CaptureInventory {
  const form = (id: string, name: string): CaptureAsset => ({
    id,
    name,
    kind: "form",
    inUse: true,
    sourceUrl: `https://ghl-qa.invalid/forms/${id}`,
    alternativeUrl: `https://hgs-qa.invalid/forms/${id}`,
    formId: null,
    fields: [
      {
        key: "full_name",
        target: "fullName",
        label: "Nombre QA",
        required: true,
        alternativeRequired: true,
      },
      {
        key: "email_address",
        target: "email",
        label: "Correo QA",
        required: true,
        alternativeRequired: true,
      },
      {
        key: "vehicle_interest",
        target: "interest",
        label: "Vehículo de interés QA",
        required: false,
        alternativeRequired: false,
      },
    ],
    consent: {
      processingText: "Acepto el tratamiento de estos datos sintéticos para el ensayo QA local.",
      marketingText:
        "Acepto comunicaciones de marketing en este ensayo sintético. No se realizarán envíos.",
      policyUrl: "https://hgs-qa.invalid/privacy",
      alternativeProcessingText:
        "Acepto el tratamiento de estos datos sintéticos para el ensayo QA local.",
      alternativeMarketingText:
        "Acepto comunicaciones de marketing en este ensayo sintético. No se realizarán envíos.",
      alternativePolicyUrl: "https://hgs-qa.invalid/privacy",
    },
  });
  return {
    schema: "hgs_capture_qa_v1",
    scope: "qa_only",
    tenantId,
    locationId,
    locationName: "APX-G09 QA · formularios y páginas",
    assets: [
      form("form-vehicle", "APX-G09 QA · consulta de vehículo"),
      form("form-visit", "APX-G09 QA · solicitud de visita"),
      {
        id: "page-vehicle",
        name: "APX-G09 QA · página de vehículo",
        kind: "page",
        inUse: true,
        sourceUrl: "https://ghl-qa.invalid/vehicles",
        alternativeUrl: "https://hgs-qa.invalid/vehicles",
        formId: "form-vehicle",
        fields: [],
        consent: null,
      },
    ],
  };
}
