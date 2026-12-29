import { ENTITY_KINDS, type BackupBundle } from "./backup-contract";

export function qaBundle(dealerId: string): BackupBundle {
  const locationId = "qa-permanent-apx-g01",
    from = "2026-12-28T00:00:00.000Z",
    to = "2026-12-28T23:59:59.000Z";
  const data: Record<string, Array<Record<string, unknown>>> = {
    contacts: [
      { id: "g01-contact", name: "APX-G01 QA · respaldo permanente", preferredLanguage: "es" },
    ],
    conversations: [{ id: "g01-thread", contactId: "g01-contact", channel: "WhatsApp" }],
    messages: [
      {
        id: "g01-in",
        conversationId: "g01-thread",
        contactId: "g01-contact",
        direction: "inbound",
        body: "Nuevo · mensaje original del cliente",
      },
      {
        id: "g01-out",
        conversationId: "g01-thread",
        contactId: "g01-contact",
        direction: "outbound",
        body: "Guardar · borrador original del asesor",
        status: "not_sent",
      },
    ],
    consents: [{ id: "g01-consent", contactId: "g01-contact", granted: false }],
    appointments: [
      {
        id: "g01-visit",
        contactId: "g01-contact",
        calendarId: "g01-calendar",
        status: "scheduled",
        startsAt: "2026-12-28T17:00:00.000Z",
      },
    ],
    origins: [
      {
        id: "g01-origin",
        contactId: "g01-contact",
        source: "qa-synthetic",
        adId: "qa-not-a-real-ad",
      },
    ],
    workflows: [
      {
        id: "g01-workflow",
        name: "APX-G01 QA · workflow inerte",
        status: "draft",
        enabled: false,
        steps: [],
      },
    ],
    phoneNumbers: [{ id: "g01-number", number: "QA-NO-ENVIAR", connected: false }],
    forms: [{ id: "g01-form", name: "APX-G01 QA · formulario inerte", published: false }],
    pages: [{ id: "g01-page", name: "APX-G01 QA · página inerte", published: false }],
    users: [{ id: "g01-owner", email: "qa.meta.gestor@hgs.test", role: "manager" }],
    calendars: [{ id: "g01-calendar", timezone: "America/Bogota", name: "APX-G01 QA · agenda" }],
  };
  return {
    schemaVersion: 1,
    kind: "qa",
    dealerId,
    locationId,
    locationName: "APX-G01 QA · origen sintético permanente",
    capturedAt: "2026-12-28T16:00:00.000Z",
    collections: Object.fromEntries(
      ENTITY_KINDS.map((kind) => [
        kind,
        {
          status: "complete",
          sourceTotal: data[kind]!.length,
          owner: "qa.meta.gestor@hgs.test",
          from,
          to,
          records: data[kind]!.map((record) => ({
            id: String(record.id),
            locationId,
            data: record,
          })),
        },
      ]),
    ) as BackupBundle["collections"],
  };
}
