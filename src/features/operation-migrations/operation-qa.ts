import type { OperationBundle } from "./operation-contract";

export function operationQa(
  dealerId: string,
  locationId = `qa-apx-g07:${dealerId}`,
): OperationBundle {
  const createdAt = "2026-12-29T12:00:00Z",
    updatedAt = "2026-12-29T20:00:00Z",
    stamp = { createdAt, updatedAt };
  const event = (
    action: string,
    at: string,
    startsAt: string,
    endsAt: string,
    status = action,
  ) => ({
    action,
    at,
    startsAt,
    endsAt,
    status,
    source: "qa_calendar",
    reference: `${locationId}:${action}:${at}`,
  });
  const startsAt = "2026-12-29T13:00:00-05:00",
    endsAt = "2026-12-29T13:30:00-05:00";
  const appointment = (id: string, status: string) => ({
    id,
    data: {
      ...stamp,
      contactId: "buyer",
      ownerId: "advisor",
      opportunityId: "deal-working",
      calendarId: "calendar",
      title: `APX-G07 QA · ${id}`,
      startsAt,
      endsAt,
      status,
      history: [
        event("scheduled", createdAt, startsAt, endsAt),
        ...(status === "scheduled"
          ? []
          : [
              event(
                status,
                ["completed", "no_show"].includes(status)
                  ? "2026-12-29T19:30:00Z"
                  : "2026-12-29T18:00:00Z",
                startsAt,
                endsAt,
              ),
            ]),
      ],
    },
  });
  const appointments = [
    appointment("confirmed", "confirmed"),
    appointment("cancelled", "cancelled"),
    appointment("no-show", "no_show"),
    appointment("arrival-only", "completed"),
    appointment("sale-verified", "completed"),
  ];
  Object.assign(appointments[0]!.data, {
    startsAt: "2026-12-30T10:00:00-05:00",
    endsAt: "2026-12-30T10:30:00-05:00",
  });
  appointments[0]!.data.history.push(
    event(
      "rescheduled",
      "2026-12-29T19:00:00Z",
      appointments[0]!.data.startsAt,
      appointments[0]!.data.endsAt,
      "confirmed",
    ),
  );
  Object.assign(appointments[3]!.data, {
    arrival: {
      at: "2026-12-29T18:00:00Z",
      source: "qa_reception",
      reference: `${locationId}:arrival-only`,
    },
  });
  Object.assign(appointments[4]!.data, {
    vehicleVin: "1HGCM82633A004352",
    arrival: {
      at: "2026-12-29T18:00:00Z",
      source: "qa_reception",
      reference: `${locationId}:arrival`,
    },
    sale: {
      at: "2026-12-29T19:00:00Z",
      source: "qa_dms",
      reference: `QA-${locationId.slice(-60)}`,
      verified: true,
    },
  });
  return {
    schemaVersion: 1,
    kind: "qa",
    scope: "operations",
    dealerId,
    locationId,
    locationName: "APX-G07 QA · embudo, tareas y agenda",
    capturedAt: "2026-12-29T21:00:00Z",
    timezone: "America/New_York",
    users: [{ id: "advisor", email: "qa.meta.asesor@hgs.test" }],
    stages: ["new", "working", "closing", "won", "lost"].map((targetKey) => ({
      id: "stage-" + targetKey,
      name: "QA " + targetKey,
      pipelineId: "qa-pipeline",
      targetKey,
    })),
    calendars: [{ id: "calendar", name: "Agenda QA de origen", timezone: "America/New_York" }],
    records: {
      contacts: [
        {
          id: "buyer",
          data: { ...stamp, name: "APX-G07 QA · comprador", email: "apx-g07@example.test" },
        },
      ],
      opportunities: ["new", "working", "closing", "won", "lost"].map((stage) => ({
        id: "deal-" + stage,
        data: {
          ...stamp,
          contactId: "buyer",
          ownerId: "advisor",
          stageId: "stage-" + stage,
          title: "APX-G07 QA · oportunidad " + stage,
          amountCents: 2200000,
          currency: "USD",
          nextAction: "Seguimiento QA sin envío",
          nextActionAt: "2026-12-30",
        },
      })),
      appointments,
      tasks: ["open", "in_progress", "completed", "cancelled"].map((status) => ({
        id: "task-" + status,
        data: {
          ...stamp,
          contactId: "buyer",
          ownerId: "advisor",
          sourceKind: "opportunity",
          sourceId: "deal-working",
          title: "APX-G07 QA · tarea " + status,
          status,
          dueAt: "2026-12-30T10:00:00-05:00",
          ...(status === "completed" ? { completedAt: "2026-12-29T19:00:00Z" } : {}),
        },
      })),
    },
  };
}
