import { createHash } from "node:crypto";

export class PilotError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

export const pilotDefinitions = {
  contact: {
    table: "contacts",
    key: "id",
    columns: "id,tenant_id,provider_contact_id,display_name,email,phone,consent_state",
  },
  conversation: {
    table: "conversations",
    key: "id",
    columns: "id,tenant_id,contact_id,provider_conversation_id,channel,assigned_user_id",
  },
  message: {
    table: "messages",
    key: "id",
    columns:
      "id,tenant_id,conversation_id,external_id,direction,sender_type,sender_user_id,content,status,provider_message_id,created_at",
  },
  touchpoint: {
    table: "marketing_touchpoints",
    key: "id",
    columns:
      "id,tenant_id,contact_id,conversation_id,message_id,provenance,ad_id,advertised_vehicle_vin,advertised_vehicle_reference,advertised_vehicle_evidence_kind",
  },
  inventory: {
    table: "inventory_units",
    key: "id",
    columns:
      "id,tenant_id,source_id,vin,branch_code,stock_number,year,make,model,condition,price_cents,currency,status,source_updated_at,row_version,confirmed_version,confirmed_at",
  },
  inventorySource: {
    table: "inventory_sources",
    key: "source_id",
    columns: "tenant_id,source_id,state,last_confirmed_at",
  },
  assistance: {
    table: "conversation_assistance",
    key: "conversation_id",
    columns: "tenant_id,conversation_id,mode,revision,changed_by",
  },
  qualification: {
    table: "commercial_qualification",
    key: "contact_id",
    columns:
      "tenant_id,contact_id,status,source_message_id,specific_request,purchase_window,intent_confirmed,contact_reachable,bdc_reviewed_by,revision,rule_version,policy_version",
  },
  qualificationHistory: {
    table: "commercial_qualification_history",
    key: "id",
    columns: "id,tenant_id,contact_id,revision,status,source_message_id,actor_user_id",
  },
  opportunity: {
    table: "opportunities",
    key: "id",
    columns:
      "id,tenant_id,contact_id,title,stage,assigned_user_id,amount_cents,currency_code,next_action",
  },
  appointment: {
    table: "appointments",
    key: "id",
    columns:
      "id,tenant_id,contact_id,opportunity_id,assigned_user_id,title,starts_at,ends_at,status,vehicle_vin,reminder_minutes,reminder_at",
  },
  evidence: {
    table: "appointment_evidence",
    key: "appointment_id",
    columns:
      "appointment_id,tenant_id,arrival_at,arrival_source,arrival_reference,sale_at,sale_source,sale_folio,recorded_by_user_id",
  },
  task: {
    table: "crm_tasks",
    key: "id",
    columns:
      "id,tenant_id,contact_id,source_entity_type,source_entity_id,title,status,assigned_user_id,completed_at",
  },
  signal: {
    table: "commercial_signal_ledger",
    key: "id",
    columns:
      "id,tenant_id,contact_id,opportunity_id,source_message_id,touchpoint_id,event_name,status,reason_code,channel,emitter,route_version,provider_ack_id,delivered_at,delivery_error,delivery_attempts,claim_token,claimed_at,delivery_review_required",
  },
} as const;
export type PilotKind = keyof typeof pilotDefinitions;
export type PilotRecord = { kind: PilotKind; key: string; snapshot: Record<string, any> };
export type PilotComparison = PilotRecord & {
  actual: Record<string, any> | null;
  matches: boolean;
  changedFields: string[];
};
export type PilotRefs = {
  contact: string;
  conversation: string;
  messageA: string;
  messageB: string;
  humanReply: string;
  touchpointA: string;
  touchpointB: string;
  vehicleB: string;
  alternativeVehicle: string;
  inventorySource: string;
  qualificationHistory: string;
  opportunity: string;
  arrivalAppointment: string;
  saleAppointment: string;
  task: string;
  signal: string;
  advisor: string;
  advertisedVin: string;
  alternativeVin: string;
};

export function pilotFingerprint(value: unknown): string {
  const canonical = (entry: any): any => {
    if (entry instanceof Date) return entry.toISOString();
    if (Array.isArray(entry)) return entry.map(canonical);
    if (entry && typeof entry === "object")
      return Object.fromEntries(
        Object.keys(entry)
          .sort()
          .map((key) => [key, canonical(entry[key])]),
      );
    return entry;
  };
  return createHash("sha256")
    .update(JSON.stringify(canonical(value)))
    .digest("hex");
}

export function pilotInput(value: unknown, keys: string[]): Record<string, any> {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !keys.includes(key))
  )
    throw new PilotError("Revisa los campos del ensayo QA.");
  return value as Record<string, any>;
}

export function pilotText(value: unknown, maximum = 160): string {
  if (
    typeof value !== "string" ||
    value.length > maximum ||
    !value.trim() ||
    /[\u0000-\u001f]/.test(value)
  )
    throw new PilotError("Revisa los textos del ensayo y sus límites.");
  return value.trim();
}

export function evaluatePilot(
  refs: PilotRefs,
  rows: PilotComparison[],
  safety: Record<string, number>,
  routesMatch: boolean,
) {
  const get = (kind: PilotKind, key: string) =>
    rows.find((row) => row.kind === kind && row.key === key)?.actual;
  const contact = get("contact", refs.contact);
  const conversation = get("conversation", refs.conversation);
  const message = get("message", refs.messageB);
  const source = get("touchpoint", refs.touchpointB);
  const qualification = get("qualification", refs.contact);
  const opportunity = get("opportunity", refs.opportunity);
  const appointment = get("appointment", refs.saleAppointment);
  const arrival = get("evidence", refs.arrivalAppointment);
  const sale = get("evidence", refs.saleAppointment);
  const signal = get("signal", refs.signal);
  const check = (code: string, gate: number, passed: unknown) => ({
    code,
    gate,
    passed: Boolean(passed),
  });
  const checks = [
    check("records_preserved", 1, rows.length === 20 && rows.every((row) => row.matches)),
    check(
      "same_buyer",
      1,
      contact &&
        conversation?.contact_id === refs.contact &&
        opportunity?.contact_id === refs.contact &&
        appointment?.contact_id === refs.contact,
    ),
    check(
      "ad_b_origin",
      1,
      message?.conversation_id === refs.conversation &&
        message?.direction === "inbound" &&
        source?.message_id === refs.messageB &&
        source?.advertised_vehicle_vin === refs.advertisedVin &&
        source?.provenance === "qa_local",
    ),
    check(
      "assigned_advisor",
      2,
      conversation?.assigned_user_id === refs.advisor &&
        opportunity?.assigned_user_id === refs.advisor &&
        appointment?.assigned_user_id === refs.advisor,
    ),
    check("human_takeover", 2, get("assistance", refs.conversation)?.mode === "human"),
    check(
      "human_reply_qa_history",
      2,
      get("message", refs.humanReply)?.sender_user_id === refs.advisor &&
        get("message", refs.humanReply)?.direction === "outbound" &&
        get("message", refs.humanReply)?.status === "sent" &&
        !get("message", refs.humanReply)?.provider_message_id &&
        String(get("message", refs.humanReply)?.external_id ?? "").startsWith(
          "qa-history:apx-p01:",
        ),
    ),
    check(
      "commercial_qualification",
      2,
      qualification?.status === "ready_to_advance" &&
        qualification?.source_message_id === refs.messageB &&
        qualification?.bdc_reviewed_by === refs.advisor,
    ),
    check(
      "inventory_alternative",
      2,
      get("inventory", refs.vehicleB)?.vin === refs.advertisedVin &&
        get("inventory", refs.alternativeVehicle)?.vin === refs.alternativeVin &&
        refs.advertisedVin !== refs.alternativeVin &&
        get("inventory", refs.alternativeVehicle)?.status === "available",
    ),
    check(
      "single_frozen_signal",
      3,
      signal?.contact_id === refs.contact &&
        signal?.opportunity_id === refs.opportunity &&
        signal?.source_message_id === refs.messageB &&
        signal?.touchpoint_id === refs.touchpointB &&
        signal?.status === "compared" &&
        ["ghl", "hgs_direct"].includes(signal.emitter) &&
        signal.route_version > 0 &&
        signal?.delivery_review_required === true &&
        signal?.delivery_attempts === 0 &&
        !signal?.provider_ack_id &&
        !signal?.delivered_at &&
        !signal?.claim_token &&
        !signal?.claimed_at &&
        safety.signals === 1,
    ),
    check("original_routes_preserved", 3, routesMatch),
    check(
      "no_external_activity",
      3,
      [
        "outboundMessages",
        "providerReceipts",
        "automationEvents",
        "legacyEvents",
        "activeReminders",
        "unexpectedLinks",
      ].every((key) => safety[key] === 0),
    ),
    check(
      "arrival_is_not_sale",
      4,
      arrival?.arrival_at && arrival.sale_at === null && arrival.sale_folio === null,
    ),
    check(
      "alternative_sale_qa",
      4,
      appointment?.opportunity_id === refs.opportunity &&
        appointment?.vehicle_vin === refs.alternativeVin &&
        sale?.arrival_at &&
        sale?.sale_at &&
        sale?.sale_source === "qa_import" &&
        String(sale?.sale_folio ?? "").startsWith("QA-P01-") &&
        opportunity?.stage === "won",
    ),
  ];
  return {
    checks,
    matched: checks.every((entry) => entry.passed),
    productionReady: false,
    realBlockers: [
      "real_dealer_inventory_and_restore",
      "real_operating_acceptance_and_dms",
      "provider_credentials_and_channel_receipts",
      "authorized_cutover_and_real_rollback",
    ],
  };
}
