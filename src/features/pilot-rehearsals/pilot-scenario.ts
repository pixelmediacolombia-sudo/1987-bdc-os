import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { evaluateCommercialQualification } from "@/modules/control/domain/commercial-qualification";
import { PilotError, pilotFingerprint, type PilotKind, type PilotRefs } from "./pilot-domain";

export async function createPilotScenario(
  client: PoolClient,
  tenant: string,
  actor: string,
  runId: string,
  title: string,
): Promise<PilotRefs> {
  const memberships = (
    await client.query<{ id: string; email: string; role: string }>(
      `SELECT u.id::text,u.email,m.role FROM public.app_users u
     JOIN public.user_tenant_memberships m ON m.user_id=u.id WHERE m.tenant_id=$1 AND u.status='active'
     AND u.email=ANY($2::text[])`,
      [tenant, ["qa.meta.gestor@hgs.test", "qa.meta.asesor@hgs.test"]],
    )
  ).rows;
  const advisor = memberships.find(
    (user) => user.email === "qa.meta.asesor@hgs.test" && user.role === "advisor",
  );
  if (
    !advisor ||
    !memberships.some((user) => user.email === "qa.meta.gestor@hgs.test" && user.role === "manager")
  )
    throw new PilotError(
      "El ensayo requiere las cuentas QA existentes de gestor y asesor en su dealer.",
      409,
    );
  const assigned = (
    await client.query(
      "SELECT count(*)::int AS n FROM public.user_tenant_memberships WHERE user_id=ANY($1::uuid[])",
      [memberships.map((user) => user.id)],
    )
  ).rows[0];
  if (assigned.n !== 2)
    throw new PilotError("Conserva la pertenencia única al dealer de las cuentas QA.", 409);
  const refs: PilotRefs = {
    contact: randomUUID(),
    conversation: randomUUID(),
    messageA: randomUUID(),
    messageB: randomUUID(),
    humanReply: randomUUID(),
    touchpointA: randomUUID(),
    touchpointB: randomUUID(),
    vehicleB: randomUUID(),
    alternativeVehicle: randomUUID(),
    inventorySource: `qa:apx-p01:${runId}`,
    qualificationHistory: randomUUID(),
    opportunity: randomUUID(),
    arrivalAppointment: randomUUID(),
    saleAppointment: randomUUID(),
    task: randomUUID(),
    signal: randomUUID(),
    advisor: advisor.id,
    advertisedVin: `1HGCM${pilotFingerprint(`${runId}:advertised`).slice(0, 12).toUpperCase()}`,
    alternativeVin: `1HGCM${pilotFingerprint(`${runId}:alternative`).slice(0, 12).toUpperCase()}`,
  };
  const at = (minutes: number) => new Date(Date.now() + minutes * 60000).toISOString();
  await client.query("SELECT set_config('app.history_import','true',true)");
  await client.query(
    `INSERT INTO public.contacts(id,tenant_id,provider_contact_id,display_name,email,phone,preferred_language,consent_state)
    VALUES ($1,$2,$3,$4,$5,'+12025550109','es','unknown')`,
    [
      refs.contact,
      tenant,
      `manual:qa-permanent:apx-p01:${runId}`,
      title,
      `qa-p01-${runId.slice(0, 8)}@example.test`,
    ],
  );
  await client.query(
    `INSERT INTO public.conversations(id,tenant_id,contact_id,provider_conversation_id,channel,assigned_user_id)
    VALUES ($1,$2,$3,$4,'whatsapp',$5)`,
    [refs.conversation, tenant, refs.contact, `manual:qa-permanent:apx-p01:${runId}`, refs.advisor],
  );
  for (const [id, content, stamp] of [
    [refs.messageA, "[QA sintética] Consulta anterior del anuncio A.", at(-120)],
    [
      refs.messageB,
      `[QA sintética] Vi el anuncio B del VIN ${refs.advertisedVin}. Quiero revisar una alternativa y visitar este mes.`,
      at(-100),
    ],
  ])
    await client.query(
      `INSERT INTO public.messages(id,tenant_id,conversation_id,external_id,direction,sender_type,content,status,created_at)
    VALUES ($1,$2,$3,$4,'inbound','client',$5,'received',$6)`,
      [id, tenant, refs.conversation, `qa-history:apx-p01:${id}`, content, stamp],
    );
  await client.query(
    `INSERT INTO public.messages(id,tenant_id,conversation_id,external_id,direction,sender_type,sender_user_id,content,status,created_at)
    VALUES ($1,$2,$3,$4,'outbound','user',$5,$6,'sent',$7)`,
    [
      refs.humanReply,
      tenant,
      refs.conversation,
      `qa-history:apx-p01:${refs.humanReply}`,
      refs.advisor,
      "[QA sintética · historial no enviado] Revisión humana de la alternativa y coordinación de visita. No acredita una entrega real.",
      at(-90),
    ],
  );
  for (const [id, message, ad, vin] of [
    [refs.touchpointA, refs.messageA, "A", refs.advertisedVin],
    [refs.touchpointB, refs.messageB, "B", refs.advertisedVin],
  ])
    await client.query(
      `INSERT INTO public.marketing_touchpoints(id,tenant_id,contact_id,conversation_id,message_id,provider_message_id,channel,provenance,ad_id,campaign_id,advertised_vehicle_vin,advertised_vehicle_reference,advertised_vehicle_evidence_kind)
      VALUES ($1,$2,$3,$4,$5,$6,'whatsapp','qa_local',$7,'APX-P01 QA · campaña',$8,$9,'qa')`,
      [
        id,
        tenant,
        refs.contact,
        refs.conversation,
        message,
        `qa-history:apx-p01:${message}`,
        `APX-P01 QA · anuncio ${ad}`,
        vin,
        `fixture:apx-p01:${runId}:ad-${ad}`,
      ],
    );
  await client.query(
    `INSERT INTO public.inventory_sources(tenant_id,source_id,state,last_confirmed_at) VALUES ($1,$2,'active',now())`,
    [tenant, refs.inventorySource],
  );
  for (const [id, vin, name, status] of [
    [refs.vehicleB, refs.advertisedVin, "Unidad anuncio B QA", "unavailable"],
    [refs.alternativeVehicle, refs.alternativeVin, "Alternativa QA", "available"],
  ])
    await client.query(
      `INSERT INTO public.inventory_units(id,tenant_id,source_id,vin,branch_code,stock_number,year,make,model,condition,price_cents,currency,mileage,status,source_updated_at,content_hash,row_version,confirmed_version,confirmed_at)
      VALUES ($1,$2,$3,$4,'APX-P01 QA',$5,2026,'QA',$6,'used',2200000,'USD',10000,$7,now(),$8,1,1,now())`,
      [
        id,
        tenant,
        refs.inventorySource,
        vin,
        `QA-${id.slice(0, 8)}`,
        name,
        status,
        pilotFingerprint({ vin, status }),
      ],
    );
  await client.query(
    `INSERT INTO public.conversation_assistance(tenant_id,conversation_id,mode,revision,changed_by) VALUES ($1,$2,'human',1,$3)`,
    [tenant, refs.conversation, actor],
  );
  const policy = (
    await client.query<{ version: string; require_review: boolean }>(
      `SELECT CASE WHEN v.version IS NULL THEN t.policy_version
        ELSE t.policy_version || '+dealer-' || v.version END AS version,
        COALESCE((v.overrides->'commercialQualification'->>'requireBdcReview')::boolean,true) AS require_review
        FROM public.tenants t LEFT JOIN public.dealer_policy_active a ON a.tenant_id=t.dealer_id
        LEFT JOIN public.dealer_policy_versions v ON v.id=a.version_id AND v.tenant_id=t.dealer_id
        WHERE t.dealer_id=$1`,
      [tenant],
    )
  ).rows[0];
  if (!policy) throw new PilotError("No encontramos la política actual del dealer QA.", 409);
  const decision = evaluateCommercialQualification(
    {
      contactReachable: true,
      specificRequest: "Alternativa QA al anuncio B y visita",
      purchaseWindow: "this_month",
      intentConfirmed: true,
      bdcReviewed: true,
    },
    { requireBdcReview: policy.require_review },
  );
  await client.query(
    `INSERT INTO public.commercial_qualification(tenant_id,contact_id,status,reason_code,rule_version,policy_version,source_message_id,specific_request,purchase_window,intent_confirmed,contact_reachable,bdc_reviewed_by,bdc_reviewed_at,revision)
    VALUES ($1,$2,$3,$4,'commercial_qualification_v1',$5,$6,'Alternativa QA al anuncio B y visita','this_month',true,true,$7,$8,1)`,
    [
      tenant,
      refs.contact,
      decision.status,
      decision.reason,
      policy.version,
      refs.messageB,
      refs.advisor,
      at(-80),
    ],
  );
  await client.query(
    `INSERT INTO public.commercial_qualification_history(id,tenant_id,contact_id,revision,status,reason_code,rule_version,policy_version,source_message_id,specific_request,purchase_window,intent_confirmed,contact_reachable,bdc_reviewed_by,actor_user_id)
    VALUES ($1,$2,$3,1,$4,$5,'commercial_qualification_v1',$6,$7,'Alternativa QA al anuncio B y visita','this_month',true,true,$8,$8)`,
    [
      refs.qualificationHistory,
      tenant,
      refs.contact,
      decision.status,
      decision.reason,
      policy.version,
      refs.messageB,
      refs.advisor,
    ],
  );
  await client.query(
    `INSERT INTO public.opportunities(id,tenant_id,contact_id,title,contact_name,stage,assigned_user_id,amount_cents,currency_code,next_action)
    VALUES ($1,$2,$3,$4,$5,'won',$6,2200000,'USD','Ensayo QA: revisar expediente sin enviar comunicaciones')`,
    [refs.opportunity, tenant, refs.contact, `${title} · alternativa`, title, refs.advisor],
  );
  for (const [id, vin, label, offset] of [
    [refs.arrivalAppointment, refs.advertisedVin, "solo llegada", -60],
    [refs.saleAppointment, refs.alternativeVin, "alternativa con venta QA", -30],
  ] as const) {
    await client.query(
      `INSERT INTO public.appointments(id,tenant_id,contact_id,opportunity_id,assigned_user_id,title,starts_at,ends_at,status,vehicle_vin)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'completed',$9)`,
      [
        id,
        tenant,
        refs.contact,
        refs.opportunity,
        refs.advisor,
        `APX-P01 QA · ${label}`,
        at(offset),
        at(offset + 20),
        vin,
      ],
    );
    const sold = id === refs.saleAppointment;
    await client.query(
      `INSERT INTO public.appointment_evidence(appointment_id,tenant_id,arrival_at,arrival_source,arrival_reference,sale_at,sale_source,sale_folio,recorded_by_user_id)
      VALUES ($1,$2,$3,'qa_import',$4,$5,$6,$7,$8)`,
      [
        id,
        tenant,
        at(offset),
        `fixture:apx-p01:${runId}`,
        sold ? at(-5) : null,
        sold ? "qa_import" : null,
        sold ? `QA-P01-${runId}` : null,
        actor,
      ],
    );
  }
  await client.query(
    `INSERT INTO public.crm_tasks(id,tenant_id,contact_id,source_entity_type,source_entity_id,title,description,status,assigned_user_id,created_by_user_id,completed_at)
    VALUES ($1,$2,$3,'opportunity',$4,'APX-P01 QA · revisión del caso','Tarea sintética completada. Sin comunicación externa.','completed',$5,$6,now())`,
    [refs.task, tenant, refs.contact, refs.opportunity, refs.advisor, actor],
  );
  const route = (
    await client.query(
      "SELECT selected_emitter,version FROM public.commercial_signal_routes WHERE tenant_id=$1 AND channel='whatsapp' AND event_name='LeadSubmitted'",
      [tenant],
    )
  ).rows[0];
  await client.query(
    `INSERT INTO public.commercial_signal_ledger(id,tenant_id,opportunity_id,contact_id,source_message_id,touchpoint_id,status,reason_code,rule_version,qualification_revision,compared_by,channel,emitter,route_version,delivery_review_required)
    VALUES ($1,$2,$3,$4,$5,$6,'compared','local_qa_fixture','commercial_signal_v1',1,$7,'whatsapp',$8,$9,true)`,
    [
      refs.signal,
      tenant,
      refs.opportunity,
      refs.contact,
      refs.messageB,
      refs.touchpointB,
      actor,
      route?.selected_emitter ?? null,
      route?.version ?? null,
    ],
  );
  return refs;
}

export function pilotKeys(refs: PilotRefs): { kind: PilotKind; key: string }[] {
  return [
    { kind: "contact", key: refs.contact },
    { kind: "conversation", key: refs.conversation },
    ...[refs.messageA, refs.messageB, refs.humanReply].map((key) => ({
      kind: "message" as const,
      key,
    })),
    ...[refs.touchpointA, refs.touchpointB].map((key) => ({ kind: "touchpoint" as const, key })),
    ...[refs.vehicleB, refs.alternativeVehicle].map((key) => ({ kind: "inventory" as const, key })),
    { kind: "inventorySource", key: refs.inventorySource },
    { kind: "assistance", key: refs.conversation },
    { kind: "qualification", key: refs.contact },
    { kind: "qualificationHistory", key: refs.qualificationHistory },
    { kind: "opportunity", key: refs.opportunity },
    ...[refs.arrivalAppointment, refs.saleAppointment].map((key) => ({
      kind: "appointment" as const,
      key,
    })),
    ...[refs.arrivalAppointment, refs.saleAppointment].map((key) => ({
      kind: "evidence" as const,
      key,
    })),
    { kind: "task", key: refs.task },
    { kind: "signal", key: refs.signal },
  ];
}
