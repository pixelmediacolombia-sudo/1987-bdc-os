import { createHash } from "node:crypto";

export const ENTITY_KINDS = [
  "contacts",
  "conversations",
  "messages",
  "consents",
  "appointments",
  "origins",
  "workflows",
  "phoneNumbers",
  "forms",
  "pages",
  "users",
  "calendars",
] as const;
export type EntityKind = (typeof ENTITY_KINDS)[number];
export type BackupRecord = { id: string; locationId: string; data: Record<string, unknown> };
export type BackupCollection = {
  status: "complete" | "partial" | "unavailable" | "not_used";
  sourceTotal: number | null;
  owner: string;
  from: string;
  to: string;
  records: BackupRecord[];
};
export type BackupBundle = {
  schemaVersion: 1;
  kind: "qa";
  dealerId: string;
  locationId: string;
  locationName: string;
  capturedAt: string;
  collections: Record<EntityKind, BackupCollection>;
};

export class BackupError extends Error {
  constructor(
    message: string,
    public readonly status = 400,
  ) {
    super(message);
  }
}
const object = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
const stamp = (value: unknown) =>
  typeof value === "string" &&
  /^\d{4}-\d{2}-\d{2}T/.test(value) &&
  Number.isFinite(Date.parse(value));
const text = (value: unknown, max = 180): value is string =>
  typeof value === "string" && value.trim().length > 0 && value.length <= max;

function inspect(value: unknown, depth = 0): void {
  if (depth > 30) throw new BackupError("El archivo supera la profundidad permitida.");
  if (Array.isArray(value)) {
    value.forEach((item) => inspect(item, depth + 1));
    return;
  }
  if (!object(value)) return;
  for (const [key, item] of Object.entries(value)) {
    if (
      /^(authorization|password|passwordhash|token|accesstoken|refreshtoken|apikey|clientsecret|appsecret|privatekey|cookie|encryptedtoken|proto|constructor|prototype)$/.test(
        key.replace(/[-_\s]/g, "").toLowerCase(),
      )
    )
      throw new BackupError("Retira credenciales y secretos del archivo antes de cargarlo.");
    inspect(item, depth + 1);
  }
}

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (object(value))
    return (
      "{" +
      Object.keys(value)
        .sort()
        .map((key) => JSON.stringify(key) + ":" + canonical(value[key]))
        .join(",") +
      "}"
    );
  return JSON.stringify(value) ?? "null";
}
export const checksum = (value: unknown) =>
  createHash("sha256").update(canonical(value)).digest("hex");

export function validateBundle(value: unknown, dealerId: string): BackupBundle {
  if (Buffer.byteLength(JSON.stringify(value) ?? "") > 2_000_000)
    throw new BackupError("El archivo supera el límite de 2 MB.", 413);
  inspect(value);
  if (
    !object(value) ||
    value.schemaVersion !== 1 ||
    value.kind !== "qa" ||
    value.dealerId !== dealerId ||
    !text(value.locationId, 120) ||
    !text(value.locationName) ||
    !stamp(value.capturedAt) ||
    !object(value.collections)
  )
    throw new BackupError(
      "Usa un archivo APX-G01 QA válido para este dealer. El inventario real de GHL sigue pendiente.",
    );
  if (
    Object.keys(value).some(
      (key) =>
        ![
          "schemaVersion",
          "kind",
          "dealerId",
          "locationId",
          "locationName",
          "capturedAt",
          "collections",
        ].includes(key),
    ) ||
    Object.keys(value.collections).some((key) => !ENTITY_KINDS.includes(key as EntityKind))
  )
    throw new BackupError("El archivo contiene secciones no reconocidas.");
  let total = 0;
  for (const kind of ENTITY_KINDS) {
    const collection = value.collections[kind];
    if (
      !object(collection) ||
      !["complete", "partial", "unavailable", "not_used"].includes(String(collection.status)) ||
      !text(collection.owner) ||
      !stamp(collection.from) ||
      !stamp(collection.to) ||
      Date.parse(String(collection.from)) > Date.parse(String(collection.to)) ||
      !Array.isArray(collection.records) ||
      collection.records.length > 2000
    )
      throw new BackupError("Completa el estado, responsable, ventana y registros de cada origen.");
    if (
      collection.sourceTotal !== null &&
      (!Number.isSafeInteger(collection.sourceTotal) ||
        Number(collection.sourceTotal) < collection.records.length)
    )
      throw new BackupError("El conteo declarado no coincide con los registros.");
    if (collection.status === "complete" && collection.sourceTotal !== collection.records.length)
      throw new BackupError("Una colección completa necesita un conteo conciliado.");
    if (
      ["unavailable", "not_used"].includes(String(collection.status)) &&
      collection.records.length
    )
      throw new BackupError(
        "Un origen no disponible o no utilizado no puede declarar registros copiados.",
      );
    if (collection.status === "not_used" && collection.sourceTotal !== 0)
      throw new BackupError("Un origen no utilizado debe declarar cero registros.");
    const ids = new Set<string>();
    for (const record of collection.records) {
      if (
        !object(record) ||
        !text(record.id, 180) ||
        record.locationId !== value.locationId ||
        !object(record.data) ||
        Object.keys(record).some((key) => !["id", "locationId", "data"].includes(key))
      )
        throw new BackupError(
          "Hay registros sin identificador, con formato inválido o de otra subcuenta.",
        );
      if (ids.has(record.id))
        throw new BackupError("Hay identificadores duplicados dentro de una colección.");
      if (
        (record.data.id !== undefined && record.data.id !== record.id) ||
        (record.data.locationId !== undefined && record.data.locationId !== value.locationId)
      )
        throw new BackupError(
          "El identificador u origen del registro no coincide con su contenido.",
        );
      ids.add(record.id);
    }
    total += collection.records.length;
  }
  if (total > 8000) throw new BackupError("El archivo supera el límite de 8000 registros.", 413);
  return value as unknown as BackupBundle;
}

export function inventory(bundle: BackupBundle) {
  const maps = Object.fromEntries(
    ENTITY_KINDS.map((kind) => [
      kind,
      new Set(bundle.collections[kind].records.map((record) => record.id)),
    ]),
  ) as Record<EntityKind, Set<string>>;
  const references: Record<string, EntityKind> = {
    contactId: "contacts",
    conversationId: "conversations",
    calendarId: "calendars",
    workflowId: "workflows",
    formId: "forms",
    pageId: "pages",
  };
  let unresolvedReferences = 0;
  const collections = ENTITY_KINDS.map((kind) => {
    const collection = bundle.collections[kind];
    for (const record of collection.records)
      for (const [field, target] of Object.entries(references)) {
        const id = record.data[field];
        if (typeof id === "string" && id && !maps[target].has(id)) unresolvedReferences++;
      }
    return {
      kind,
      status: collection.status,
      count: collection.records.length,
      sourceTotal: collection.sourceTotal,
      owner: collection.owner,
      from: collection.from,
      to: collection.to,
    };
  });
  return {
    collections,
    totalRecords: collections.reduce((sum, collection) => sum + collection.count, 0),
    unresolvedReferences,
    complete:
      collections.every((collection) => ["complete", "not_used"].includes(collection.status)) &&
      unresolvedReferences === 0,
  };
}
