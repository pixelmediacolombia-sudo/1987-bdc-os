import type { OperationBundle } from "./operation-contract";

export function operationChecks(
  bundle: OperationBundle,
  kind: string,
  sourceId: string,
  actual: Record<string, any> | null,
  ids: Map<string, string>,
  emails: Map<string, string>,
) {
  const source = bundle.records[
    kind === "evidence" ? "appointments" : (kind as keyof OperationBundle["records"])
  ].find((r) => r.id === sourceId)!.data;
  const data = source as Record<string, any>,
    native: Record<string, unknown> = {};
  const target = (k: string, id: string) => ids.get(k + ":" + id) ?? null;
  if (kind === "evidence")
    Object.assign(native, {
      arrival_at: data.arrival?.at ?? null,
      arrival_source: data.arrival ? "qa_import" : null,
      arrival_reference: data.arrival?.reference ?? null,
      sale_at: data.sale?.at ?? null,
      sale_source: data.sale ? "qa_import" : null,
      sale_folio: data.sale?.reference ?? null,
      updated_at: data.updatedAt,
    });
  else {
    Object.assign(native, { created_at: data.createdAt, updated_at: data.updatedAt });
    if (kind === "contacts")
      Object.assign(native, {
        display_name: data.name,
        phone: data.phone ?? null,
        email: data.email ?? null,
        consent_state: "unknown",
      });
    else {
      Object.assign(native, {
        title: data.title,
        contact_id: target("contacts", data.contactId),
        assigned_user_email:
          bundle.users.find((u) => u.id === data.ownerId)?.email.toLowerCase() ?? null,
      });
      if (kind === "opportunities")
        Object.assign(native, {
          stage: bundle.stages.find((s) => s.id === data.stageId)?.targetKey,
          amount_cents: String(data.amountCents),
          currency_code: data.currency,
          expected_close_date: data.expectedCloseDate ?? null,
          notes: data.notes ?? null,
          next_action: data.nextAction ?? null,
          next_action_at: data.nextActionAt ?? null,
        });
      if (kind === "appointments")
        Object.assign(native, {
          opportunity_id: data.opportunityId ? target("opportunities", data.opportunityId) : null,
          starts_at: data.startsAt,
          ends_at: data.endsAt,
          status: data.status,
          location: data.location ?? null,
          notes: data.notes ?? null,
          vehicle_vin: data.vehicleVin ?? null,
          reminder_minutes: null,
          reminder_at: null,
        });
      if (kind === "tasks")
        Object.assign(native, {
          source_entity_type: data.sourceKind,
          source_entity_id: target(
            data.sourceKind === "contact"
              ? "contacts"
              : data.sourceKind === "opportunity"
                ? "opportunities"
                : "appointments",
            data.sourceId,
          ),
          description: data.description ?? null,
          status: data.status,
          due_at: data.dueAt,
          completed_at: data.completedAt ?? null,
        });
    }
  }
  return Object.entries(native).map(([field, expected]) => {
    const value =
      field === "assigned_user_email"
        ? (emails.get(String(actual?.assigned_user_id))?.toLowerCase() ?? null)
        : (actual?.[field] ?? null);
    const equal =
      expected === null
        ? value === null
        : field.endsWith("_at") && typeof expected === "string" && typeof value === "string"
          ? Date.parse(expected) === Date.parse(value)
          : field === "amount_cents"
            ? String(expected) === String(value)
            : expected === value;
    return { field, expected, actual: value, matches: actual !== null && equal };
  });
}
