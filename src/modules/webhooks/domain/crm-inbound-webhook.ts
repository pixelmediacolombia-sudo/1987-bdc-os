import { createHash } from "node:crypto";
import {
  parseContactInput,
  type ContactInput,
} from "@/features/contacts/application/contacts.service";

export type CrmInboundContactPayload = {
  contact: ContactInput & { displayName: string };
  source: string | null;
  externalId: string | null;
};

export function parseCrmInboundContactPayload(input: unknown): {
  value?: CrmInboundContactPayload;
  error?: string;
} {
  if (!input || typeof input !== "object" || Array.isArray(input))
    return { error: "El cuerpo debe ser un objeto JSON." };
  const body = input as Record<string, unknown>;
  if (!body.contact || typeof body.contact !== "object" || Array.isArray(body.contact))
    return { error: "Incluye un objeto contact." };
  const rawContact = body.contact as Record<string, unknown>;
  const rawName = rawContact.name ?? rawContact.displayName;
  if (typeof rawName !== "string" || !rawName.trim())
    return { error: "El nombre del contacto es obligatorio." };
  if (rawName.trim().length > 120) return { error: "El nombre debe tener hasta 120 caracteres." };
  const parsed = parseContactInput({
    displayName: rawName,
    ...(Object.hasOwn(rawContact, "phone") ? { phone: rawContact.phone } : {}),
    ...(Object.hasOwn(rawContact, "email") ? { email: rawContact.email } : {}),
    ...(Object.hasOwn(rawContact, "preferredLanguage")
      ? { preferredLanguage: rawContact.preferredLanguage }
      : {}),
  });
  if (!parsed.value || parsed.error)
    return { error: parsed.error ?? "Revisa los datos del contacto." };
  const displayName = parsed.value.displayName?.trim();
  if (!displayName) return { error: "El nombre del contacto es obligatorio." };
  if (typeof rawContact.name === "string" && rawContact.name.trim().length > 120)
    return { error: "El nombre debe tener hasta 120 caracteres." };
  if (typeof rawContact.displayName === "string" && rawContact.displayName.trim().length > 120)
    return { error: "El nombre debe tener hasta 120 caracteres." };
  if (!parsed.value.phone && !parsed.value.email)
    return { error: "Incluye teléfono o correo para identificar al contacto." };
  const source = optionalIdentifier(body.source, 80);
  const externalId = optionalIdentifier(body.externalId, 120);
  if (source === undefined || externalId === undefined)
    return { error: "source y externalId deben ser textos breves." };
  return { value: { contact: { ...parsed.value, displayName }, source, externalId } };
}

export function crmInboundRequestHash(value: CrmInboundContactPayload): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        source: value.source,
        externalId: value.externalId,
        contact: {
          displayName: value.contact.displayName,
          phone: value.contact.phone ?? null,
          email: value.contact.email ?? null,
          preferredLanguage: value.contact.preferredLanguage ?? null,
        },
      }),
      "utf8",
    )
    .digest("hex");
}

function optionalIdentifier(value: unknown, maximum: number): string | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return undefined;
  const normalized = value.trim();
  return normalized && normalized.length <= maximum ? normalized : normalized ? undefined : null;
}
