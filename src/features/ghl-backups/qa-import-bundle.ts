import { qaBundle } from "./qa-bundle";

export function qaImportBundle(dealerId: string) {
  const bundle = qaBundle(dealerId);
  bundle.locationName = "APX-G02 QA · importación permanente";
  bundle.capturedAt = "2026-12-29T12:00:00.000Z";
  // Same synthetic source, distinct record identities. Never mutate the G01 archive.
  for (const collection of Object.values(bundle.collections)) {
    collection.from = "2026-12-29T00:00:00.000Z";
    collection.to = "2026-12-29T23:59:59.000Z";
    for (const record of collection.records) {
      record.id = record.id.replace("g01-", "g02-");
      for (const [key, value] of Object.entries(record.data))
        if ((key === "id" || key.endsWith("Id")) && typeof value === "string")
          record.data[key] = value.replace("g01-", "g02-");
      record.data.createdAt = "2026-12-29T11:00:00.000Z";
    }
  }
  bundle.collections.contacts.records[0]!.data.name = "APX-G02 QA · contacto importado";
  bundle.collections.conversations.records[0]!.data.ownerId = "g02-owner";
  Object.assign(bundle.collections.users.records[0]!.data, {
    email: "qa.meta.asesor@hgs.test",
    role: "advisor",
  });
  Object.assign(bundle.collections.appointments.records[0]!.data, {
    ownerId: "g02-owner",
    title: "APX-G02 QA · cita importada",
    startsAt: "2026-12-29T17:00:00.000Z",
    endsAt: "2026-12-29T17:30:00.000Z",
  });
  return bundle;
}
