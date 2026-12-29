import { ENTITY_KINDS, type BackupBundle, type EntityKind } from "./backup-contract";

export type ImportIssue = { kind: string; sourceId: string; code: string; detail: string };
export type ImportPlan = {
  canImport: boolean;
  collections: { kind: string; count: number; action: "import" | "map" | "inventory" }[];
  errors: ImportIssue[];
  warnings: ImportIssue[];
};
export const OPERATIONAL = ["contacts", "conversations", "messages", "appointments"] as const;
const imported = new Set<string>([...OPERATIONAL, "consents", "origins"]);
export const validDate = (value: unknown): value is string =>
  typeof value === "string" &&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(value) &&
  Number.isFinite(Date.parse(value));
const nonempty = (value: unknown, max = 500): value is string =>
  typeof value === "string" && value.trim().length > 0 && value.length <= max;

// Validation is read-only. Unsupported collections remain explicitly inventoried.
export function planImport(bundle: BackupBundle, owners: Record<string, string>): ImportPlan {
  const errors: ImportIssue[] = [],
    warnings: ImportIssue[] = [];
  const maps = Object.fromEntries(
    ENTITY_KINDS.map((kind) => [
      kind,
      new Map(bundle.collections[kind].records.map((r) => [r.id, r.data])),
    ]),
  ) as Record<EntityKind, Map<string, Record<string, unknown>>>;
  const issue = (kind: string, sourceId: string, code: string, detail: string) =>
    errors.push({ kind, sourceId, code, detail });
  const consentContacts = new Set<string>();
  for (const kind of ENTITY_KINDS) {
    const collection = bundle.collections[kind];
    if (!["complete", "not_used"].includes(collection.status))
      issue(kind, "", "incomplete", "Cobertura incompleta: no se importa un lote parcial.");
    for (const record of collection.records) {
      const d = record.data,
        id = record.id;
      const ref = (field: string, target: EntityKind, required = true) => {
        if (!required && d[field] === undefined) return;
        if (typeof d[field] !== "string" || !maps[target].has(String(d[field])))
          issue(kind, id, "reference", `Referencia sin resolver: ${field}.`);
      };
      if (imported.has(kind)) {
        if (d.createdAt !== undefined && !validDate(d.createdAt))
          issue(kind, id, "date", "createdAt debe incluir fecha, hora y zona.");
        if (d.createdAt === undefined)
          warnings.push({
            kind,
            sourceId: id,
            code: "capture_date",
            detail: "Sin createdAt: se usará la fecha de captura, conservando esta procedencia.",
          });
      }
      if (kind === "users" && (!nonempty(d.email) || !owners[String(d.email).toLowerCase()]))
        issue(
          kind,
          id,
          "owner",
          "El responsable debe ser un usuario activo de este dealer; no se crean cuentas.",
        );
      if (kind === "contacts") {
        if (!nonempty(d.name, 180)) issue(kind, id, "name", "Falta nombre de contacto válido.");
        if (
          d.preferredLanguage !== undefined &&
          !["es", "en", "unknown"].includes(String(d.preferredLanguage))
        )
          issue(kind, id, "language", "Idioma de contacto no admitido.");
        for (const field of ["phone", "email"])
          if (d[field] !== undefined && !nonempty(d[field], 254))
            issue(kind, id, "field", `Campo inválido: ${field}.`);
      }
      if (kind === "conversations") {
        ref("contactId", "contacts");
        ref("ownerId", "users");
        if (!["WhatsApp", "Messenger", "Instagram", "SMS", "Email"].includes(String(d.channel)))
          issue(kind, id, "channel", "Canal no admitido.");
      }
      if (kind === "messages") {
        ref("conversationId", "conversations");
        ref("contactId", "contacts");
        if (maps.conversations.get(String(d.conversationId))?.contactId !== d.contactId)
          issue(kind, id, "contact_mismatch", "El contacto no corresponde a la conversación.");
        if (
          !["inbound", "outbound"].includes(String(d.direction)) ||
          typeof d.body !== "string" ||
          d.body.length > 100_000
        )
          issue(kind, id, "message", "Dirección o texto de mensaje inválido.");
        if (
          d.status !== undefined &&
          !["received", "sent", "delivered", "read", "not_sent", "failed"].includes(
            String(d.status),
          )
        )
          issue(kind, id, "status", "Estado de mensaje no admitido.");
      }
      if (kind === "consents") {
        ref("contactId", "contacts");
        if (typeof d.granted !== "boolean")
          issue(kind, id, "consent", "El consentimiento debe ser booleano explícito.");
        if (consentContacts.has(String(d.contactId)))
          issue(
            kind,
            id,
            "consent_conflict",
            "Múltiples consentimientos requieren conciliación previa.",
          );
        consentContacts.add(String(d.contactId));
      }
      if (kind === "origins") {
        ref("contactId", "contacts");
        if (!nonempty(d.source)) issue(kind, id, "origin", "Falta la fuente de procedencia.");
      }
      if (kind === "appointments") {
        ref("contactId", "contacts");
        ref("calendarId", "calendars");
        ref("ownerId", "users");
        if (
          !nonempty(d.title, 120) ||
          String(d.title).trim().length < 2 ||
          !validDate(d.startsAt) ||
          !validDate(d.endsAt) ||
          Date.parse(String(d.endsAt)) <= Date.parse(String(d.startsAt))
        )
          issue(
            kind,
            id,
            "appointment",
            "La cita necesita título, inicio y fin con zona y duración positiva.",
          );
        if (
          !["scheduled", "confirmed", "cancelled", "completed", "no_show"].includes(
            String(d.status),
          )
        )
          issue(kind, id, "status", "Estado de cita no admitido.");
      }
    }
  }
  return {
    canImport: errors.length === 0,
    collections: ENTITY_KINDS.map((kind) => ({
      kind,
      count: bundle.collections[kind].records.length,
      action: imported.has(kind) ? "import" : kind === "users" ? "map" : "inventory",
    })),
    errors,
    warnings,
  };
}
