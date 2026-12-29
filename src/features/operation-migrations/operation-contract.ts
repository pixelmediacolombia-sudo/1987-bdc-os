import { checksum, BackupError } from "../ghl-backups/backup-contract";
import { validDate } from "../ghl-backups/import-contract";

export { checksum, BackupError };
export const kinds = ["contacts", "opportunities", "appointments", "tasks"] as const;
export type Kind = (typeof kinds)[number];
export type SourceRecord = { id: string; data: Record<string, any> };
export type OperationBundle = {
  schemaVersion: 1;
  kind: "qa";
  scope: "operations";
  dealerId: string;
  locationId: string;
  locationName: string;
  capturedAt: string;
  timezone: string;
  users: { id: string; email: string }[];
  stages: { id: string; name: string; pipelineId: string; targetKey: string }[];
  calendars: { id: string; name: string; timezone: string }[];
  records: Record<Kind, SourceRecord[]>;
};
export type Issue = { kind: string; sourceId: string; code: string; detail: string };
const object = (v: unknown): v is Record<string, any> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown, max = 180): v is string =>
  typeof v === "string" && v.trim().length > 0 && v.length <= max;
const id = (v: unknown) => text(v) && /^[-a-z0-9:_]+$/i.test(v);
const zone = (v: unknown) => {
  try {
    if (!text(v, 100)) return false;
    new Intl.DateTimeFormat("en", { timeZone: v });
    return true;
  } catch {
    return false;
  }
};
const fields: Record<Kind, string[]> = {
  contacts: ["name", "phone", "email"],
  opportunities: [
    "contactId",
    "ownerId",
    "stageId",
    "title",
    "amountCents",
    "currency",
    "expectedCloseDate",
    "notes",
    "nextAction",
    "nextActionAt",
  ],
  appointments: [
    "contactId",
    "opportunityId",
    "ownerId",
    "calendarId",
    "title",
    "startsAt",
    "endsAt",
    "status",
    "location",
    "notes",
    "vehicleVin",
    "history",
    "arrival",
    "sale",
  ],
  tasks: [
    "contactId",
    "ownerId",
    "sourceKind",
    "sourceId",
    "title",
    "description",
    "status",
    "dueAt",
    "completedAt",
  ],
};

export function parseOperations(value: unknown, dealerId: string): OperationBundle {
  if (!object(value) || Buffer.byteLength(JSON.stringify(value)) > 600000)
    throw new BackupError("Carga un inventario QA operativo de hasta 600 kB.");

  function secrets(v: unknown, depth = 0) {
    if (depth > 20) throw new BackupError("El inventario es demasiado profundo.");
    if (Array.isArray(v)) v.forEach((x) => secrets(x, depth + 1));
    else if (object(v))
      for (const [k, x] of Object.entries(v)) {
        if (
          /^(password|token|authorization|apikey|secret|cookie|privatekey|constructor|prototype|__proto__)$/i.test(
            k.replace(/[-\s]/g, ""),
          )
        )
          throw new BackupError("Retira las credenciales del inventario.");
        secrets(x, depth + 1);
      }
  }

  secrets(value);
  if (
    value.schemaVersion !== 1 ||
    value.kind !== "qa" ||
    value.scope !== "operations" ||
    value.dealerId !== dealerId ||
    !/^qa-[a-z0-9:-]{1,100}$/i.test(value.locationId ?? "") ||
    !text(value.locationName) ||
    !validDate(value.capturedAt) ||
    !zone(value.timezone) ||
    !object(value.records) ||
    Object.keys(value).some(
      (k) =>
        ![
          "schemaVersion",
          "kind",
          "scope",
          "dealerId",
          "locationId",
          "locationName",
          "capturedAt",
          "timezone",
          "users",
          "stages",
          "calendars",
          "records",
        ].includes(k),
    ) ||
    Object.keys(value.records).some((k) => !kinds.includes(k as Kind))
  )
    throw new BackupError("Usa el formato APX-G07 QA normalizado de este dealer.");
  for (const key of ["users", "stages", "calendars", ...kinds]) {
    const rows = kinds.includes(key as Kind) ? value.records[key] : value[key];
    if (!Array.isArray(rows) || rows.length > 100)
      throw new BackupError("Cada colección requiere una lista de hasta 100 registros.");
    const ids = new Set();
    for (const r of rows) {
      if (!object(r) || !id(r.id) || ids.has(r.id))
        throw new BackupError("Hay identificadores inválidos o duplicados.");
      ids.add(r.id);
    }
  }
  if (
    !value.records.contacts.length ||
    kinds.reduce((n, k) => n + value.records[k].length, 0) > 300
  )
    throw new BackupError("El inventario necesita contactos y admite hasta 300 registros.");
  return value as OperationBundle;
}

export function planOperations(
  b: OperationBundle,
  owners: Record<string, string>,
  stageKeys: string[],
) {
  const issues: Issue[] = [];
  const issue = (kind: string, sourceId: string, code: string, detail: string) =>
    issues.push({ kind, sourceId, code, detail });
  const refs = Object.fromEntries(
    [...kinds, "users", "stages", "calendars"].map((k) => [
      k,
      new Map(
        (kinds.includes(k as Kind) ? b.records[k as Kind] : (b as any)[k]).map((r: any) => [
          r.id,
          r,
        ]),
      ),
    ]),
  ) as Record<string, Map<string, any>>;
  const emails = new Set<string>();
  for (const u of b.users) {
    if (
      Object.keys(u).some((k) => !["id", "email"].includes(k)) ||
      !text(u.email, 254) ||
      !owners[u.email.toLowerCase()] ||
      emails.has(u.email.toLowerCase())
    )
      issue(
        "users",
        u.id,
        "owner",
        "Vincula cada responsable a un usuario activo y único de este dealer.",
      );
    emails.add(String(u.email).toLowerCase());
  }
  for (const s of b.stages)
    if (
      Object.keys(s).some((k) => !["id", "name", "pipelineId", "targetKey"].includes(k)) ||
      !text(s.name, 60) ||
      !id(s.pipelineId) ||
      !stageKeys.includes(s.targetKey)
    )
      issue(
        "stages",
        s.id,
        "stage",
        "Indica una etapa destino existente; no se modifican las etapas del dealer.",
      );
  for (const c of b.calendars)
    if (
      Object.keys(c).some((k) => !["id", "name", "timezone"].includes(k)) ||
      !text(c.name, 120) ||
      !zone(c.timezone)
    )
      issue("calendars", c.id, "calendar", "Conserva el nombre y zona del calendario de origen.");
  const folios = new Set<string>();
  for (const kind of kinds)
    for (const r of b.records[kind]) {
      const d = r.data;
      if (!object(d)) {
        issue(kind, r.id, "data", "Falta el contenido del registro.");
        continue;
      }
      const bad = (code: string, detail: string) => issue(kind, r.id, code, detail);
      const ref = (field: string, target: string, optional = false) => {
        if (optional && d[field] === undefined) return;
        if (typeof d[field] !== "string" || !refs[target].has(d[field]))
          bad("reference", `Referencia sin resolver: ${field}.`);
      };
      if (
        Object.keys(r).some((k) => !["id", "data"].includes(k)) ||
        Object.keys(d).some((k) => !["createdAt", "updatedAt", ...fields[kind]].includes(k))
      )
        bad("fields", "Hay campos no admitidos; no se omiten datos silenciosamente.");
      if (
        !validDate(d.createdAt) ||
        !validDate(d.updatedAt) ||
        Date.parse(d.updatedAt) < Date.parse(d.createdAt) ||
        Date.parse(d.updatedAt) > Date.parse(b.capturedAt)
      )
        bad("date", "Conserva fechas de creación y actualización con zona y orden válido.");
      if (kind === "contacts") {
        if (!text(d.name, 120)) bad("name", "Nombre de contacto inválido.");
        for (const f of ["phone", "email"])
          if (d[f] !== undefined && !text(d[f], 254)) bad("contact", "Teléfono o correo inválido.");
        continue;
      }
      ref("contactId", "contacts");
      ref("ownerId", "users");
      if (!text(d.title, kind === "tasks" ? 160 : 120) || d.title.trim().length < 2)
        bad("title", "Título inválido.");
      if (kind === "opportunities") {
        ref("stageId", "stages");
        if (
          !Number.isSafeInteger(d.amountCents) ||
          d.amountCents < 0 ||
          d.amountCents > 1e12 ||
          !/^[A-Z]{3}$/.test(d.currency ?? "")
        )
          bad("amount", "Importe o moneda inválidos.");
        for (const f of ["expectedCloseDate", "nextActionAt"])
          if (
            d[f] !== undefined &&
            (!/^\d{4}-\d{2}-\d{2}$/.test(d[f]) ||
              !validDate(d[f] + "T00:00:00Z") ||
              new Date(d[f] + "T00:00:00Z").toISOString().slice(0, 10) !== d[f])
          )
            bad("date", `Fecha inválida: ${f}.`);
        for (const f of ["notes", "nextAction"])
          if (d[f] !== undefined && !text(d[f], 1000)) bad("field", `Campo inválido: ${f}.`);
      }
      if (kind === "tasks") {
        if (!["contact", "opportunity", "appointment"].includes(d.sourceKind))
          bad("source", "La tarea requiere contacto, oportunidad o cita de origen.");
        else {
          ref(
            "sourceId",
            d.sourceKind === "contact"
              ? "contacts"
              : d.sourceKind === "opportunity"
                ? "opportunities"
                : "appointments",
          );
          const entity = refs[
            d.sourceKind === "contact"
              ? "contacts"
              : d.sourceKind === "opportunity"
                ? "opportunities"
                : "appointments"
          ].get(d.sourceId);
          if (
            entity &&
            (d.sourceKind === "contact" ? entity.id : entity.data?.contactId) !== d.contactId
          )
            bad("contact", "La tarea y su origen tienen contactos distintos.");
        }
        if (
          !["open", "in_progress", "completed", "cancelled"].includes(d.status) ||
          !validDate(d.dueAt) ||
          (d.description !== undefined && !text(d.description, 1000))
        )
          bad("task", "Revisa estado, descripción y vencimiento de la tarea.");
        if (
          d.status === "completed"
            ? !validDate(d.completedAt) ||
              Date.parse(d.completedAt) < Date.parse(d.createdAt) ||
              Date.parse(d.completedAt) > Date.parse(d.updatedAt)
            : d.completedAt !== undefined
        )
          bad("completed", "Solo una tarea completada lleva fecha de finalización válida.");
      }
      if (kind === "appointments") {
        ref("calendarId", "calendars");
        ref("opportunityId", "opportunities", true);
        const opportunity = refs.opportunities.get(d.opportunityId);
        if (opportunity && opportunity.data?.contactId !== d.contactId)
          bad("contact", "La cita y la oportunidad tienen contactos distintos.");
        const statuses = ["scheduled", "confirmed", "cancelled", "completed", "no_show"];
        if (
          !statuses.includes(d.status) ||
          !validDate(d.startsAt) ||
          !validDate(d.endsAt) ||
          Date.parse(d.endsAt) <= Date.parse(d.startsAt)
        )
          bad("appointment", "La cita necesita estado, inicio y fin con zona y duración positiva.");
        if (d.vehicleVin !== undefined && !/^[A-HJ-NPR-Z0-9]{17}$/.test(d.vehicleVin))
          bad("vin", "VIN de origen inválido.");
        for (const f of ["location", "notes"])
          if (d[f] !== undefined && !text(d[f], 1000)) bad("field", `Campo inválido: ${f}.`);
        if (!Array.isArray(d.history) || !d.history.length || d.history.length > 30)
          bad("history", "Conserva el historial de confirmación, reprogramación o cancelación.");
        else {
          let previous: any;
          for (const h of d.history) {
            if (!object(h)) {
              bad("history", "Evento inválido.");
              continue;
            }
            const actionStatus: Record<string, string> = {
              scheduled: "scheduled",
              confirmed: "confirmed",
              cancelled: "cancelled",
              completed: "completed",
              no_show: "no_show",
            };
            if (
              Object.keys(h).some(
                (k) =>
                  !["action", "at", "startsAt", "endsAt", "status", "source", "reference"].includes(
                    k,
                  ),
              ) ||
              !validDate(h.at) ||
              !validDate(h.startsAt) ||
              !validDate(h.endsAt) ||
              Date.parse(h.endsAt) <= Date.parse(h.startsAt) ||
              Date.parse(h.at) < Date.parse(previous?.at ?? d.createdAt) ||
              Date.parse(h.at) > Date.parse(d.updatedAt) ||
              !text(h.source, 80) ||
              !text(h.reference, 120) ||
              !statuses.includes(h.status) ||
              (h.action === "rescheduled"
                ? !previous ||
                  !["scheduled", "confirmed"].includes(h.status) ||
                  (Date.parse(h.startsAt) === Date.parse(previous.startsAt) &&
                    Date.parse(h.endsAt) === Date.parse(previous.endsAt))
                : actionStatus[h.action] !== h.status ||
                  (!!previous &&
                    (Date.parse(h.startsAt) !== Date.parse(previous.startsAt) ||
                      Date.parse(h.endsAt) !== Date.parse(previous.endsAt))))
            )
              bad(
                "history",
                "Hay un cambio de agenda sin cronología, fuente o referencia consistente.",
              );
            previous = h;
          }
          if (
            previous &&
            (previous.status !== d.status ||
              Date.parse(previous.startsAt) !== Date.parse(d.startsAt) ||
              Date.parse(previous.endsAt) !== Date.parse(d.endsAt))
          )
            bad("history", "El último evento debe coincidir con el estado y horario actuales.");
        }
        for (const f of ["arrival", "sale"])
          if (d[f] !== undefined) {
            const e = d[f];
            if (
              !object(e) ||
              Object.keys(e).some(
                (k) =>
                  !["at", "source", "reference", ...(f === "sale" ? ["verified"] : [])].includes(k),
              ) ||
              !validDate(e.at) ||
              Date.parse(e.at) < Date.parse(d.createdAt) ||
              Date.parse(e.at) > Date.parse(d.updatedAt) ||
              !text(e.reference, 120) ||
              e.source !== (f === "sale" ? "qa_dms" : "qa_reception") ||
              ["cancelled", "no_show"].includes(d.status) ||
              (f === "sale" && (e.verified !== true || !d.vehicleVin || d.status !== "completed"))
            )
              bad(
                "evidence",
                "La evidencia QA necesita fecha, fuente y referencia; venta requiere verificación y VIN.",
              );
            if (f === "sale" && object(e)) {
              if (folios.has(e.reference)) bad("folio", "El folio de venta QA está repetido.");
              folios.add(e.reference);
            }
          }
        if (d.arrival && d.sale && Date.parse(d.sale.at) < Date.parse(d.arrival.at))
          bad("evidence", "La venta no puede preceder a la llegada registrada.");
      }
    }
  return {
    canImport: issues.length === 0,
    issues,
    checksum: checksum(b),
    counts: kinds.map((kind) => ({ kind, count: b.records[kind].length })),
    stageMap: b.stages,
    owners: b.users.map((u) => ({
      ...u,
      destinationId: owners[String(u.email).toLowerCase()] ?? null,
    })),
    externalActions: 0,
  };
}
