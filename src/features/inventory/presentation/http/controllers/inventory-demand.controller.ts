import type { Request, Response } from "express";
import type { Pool } from "pg";
import {
  dealerUser,
  isMember,
  UUID,
} from "@/features/contacts/presentation/http/contacts.route-helpers";
import { isTenantAdvisor } from "@/features/identity/application/tenant-membership.service";
import { withTenant } from "@/features/identity/infrastructure/persistence/postgres/tenant-transaction";
import {
  listAvailableInventory,
  revalidateInventoryOfferWithinTransaction,
  type AvailableInventoryUnit,
} from "@/features/inventory/application/inventory-availability.service";

const modelKey = (value: string) => value.trim().replace(/\s+/g, " ").toLocaleLowerCase("es");
const matches = (
  unit: AvailableInventoryUnit,
  key: string,
  budgetCents: number,
  condition: string | null,
) =>
  (modelKey(unit.model) === key || modelKey(`${unit.make} ${unit.model}`) === key) &&
  unit.currency === "USD" &&
  unit.priceCents <= budgetCents &&
  (!condition || unit.condition === condition);
type DemandInput = {
  dealerId: string;
  conversationId: string;
  requested: string;
  alternatives: string[];
  budgetUsd: number;
  condition: "new" | "used" | null;
  optionVins: string[];
};

function parseInput(value: unknown): DemandInput | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const body = value as Record<string, unknown>;
  if (
    Object.keys(body).some(
      (key) =>
        ![
          "dealerId",
          "conversationId",
          "requested",
          "alternatives",
          "budgetUsd",
          "condition",
          "optionVins",
        ].includes(key),
    )
  )
    return;
  const requested =
    typeof body.requested === "string" ? body.requested.trim().replace(/\s+/g, " ") : "";
  if (
    !UUID.test(body.dealerId as string) ||
    !UUID.test(body.conversationId as string) ||
    requested.length < 2 ||
    requested.length > 80 ||
    !Array.isArray(body.alternatives) ||
    body.alternatives.length > 5 ||
    body.alternatives.some((x) => typeof x !== "string" || !x.trim() || x.length > 80) ||
    typeof body.budgetUsd !== "number" ||
    !Number.isFinite(body.budgetUsd) ||
    body.budgetUsd <= 0 ||
    body.budgetUsd > 10_000_000 ||
    ![undefined, null, "new", "used"].includes(body.condition as string) ||
    !Array.isArray(body.optionVins) ||
    body.optionVins.length > 3 ||
    body.optionVins.some((x) => typeof x !== "string" || x.length > 50)
  )
    return;
  return {
    dealerId: body.dealerId as string,
    conversationId: body.conversationId as string,
    requested,
    alternatives: body.alternatives as string[],
    budgetUsd: body.budgetUsd,
    condition: (body.condition ?? null) as "new" | "used" | null,
    optionVins: body.optionVins as string[],
  };
}

type DemandRow = {
  id: string;
  contactId: string;
  conversationId: string;
  requestedModel: string;
  modelKey: string;
  budgetCents: string;
  condition: string | null;
  outcome: string;
  soldAtSearch: boolean;
  lastSeenAt: Date;
  contactName: string;
  consentState: string;
  conversationState: string;
  assignedUserId: string | null;
  opportunityId: string | null;
};

export class InventoryDemandController {
  constructor(private readonly pool: Pool) {}

  async record(request: Request, response: Response): Promise<void> {
    try {
      const input = parseInput(request.body);
      if (!input) {
        response.status(400).json({ error: "Revisa la búsqueda de inventario." });
        return;
      }
      const user = await dealerUser(this.pool, request, response);
      if (!user) return;
      if (!(await isMember(this.pool, user.id, input.dealerId))) {
        response.status(403).json({ error: "No tienes acceso a este dealer." });
        return;
      }
      const advisorId = (await isTenantAdvisor(this.pool, user.id, input.dealerId))
        ? user.id
        : null;
      const units = await listAvailableInventory(this.pool, input.dealerId);
      const budgetCents = Math.round(input.budgetUsd * 100);
      const key = modelKey(input.requested);
      const exact = units.some((unit) => matches(unit, key, budgetCents, input.condition));
      const alternativeKeys = input.alternatives.map(modelKey);
      const proposed = units.some(
        (unit) =>
          input.optionVins.includes(unit.vin) &&
          alternativeKeys.some((name) => matches(unit, name, budgetCents, input.condition)),
      );
      const result = await withTenant(this.pool, input.dealerId, async (client) => {
        const conversation = (
          await client.query<{ contactId: string }>(
            `SELECT contact_id::text AS "contactId" FROM public.conversations
           WHERE tenant_id=$1::uuid AND id=$2::uuid AND state='open'
             AND ($3::uuid IS NULL OR assigned_user_id=$3::uuid)`,
            [input.dealerId, input.conversationId, advisorId],
          )
        ).rows[0];
        if (!conversation) return { kind: "missing" as const };
        if (exact) return { kind: "matched" as const };
        const sold =
          (
            await client.query(
              `SELECT 1 FROM public.inventory_units
          WHERE tenant_id=$1::uuid AND status='sold' AND
            (lower(trim(model))=$2 OR lower(trim(make||' '||model))=$2) LIMIT 1`,
              [input.dealerId, key],
            )
          ).rowCount! > 0;
        const row = (
          await client.query<{ id: string }>(
            `INSERT INTO public.inventory_demand
          (tenant_id,contact_id,conversation_id,requested_model,model_key,budget_cents,condition,outcome,sold_at_search)
          VALUES ($1::uuid,$2::uuid,$3::uuid,$4,$5,$6,$7,$8,$9)
          ON CONFLICT (tenant_id,contact_id,model_key) DO UPDATE SET
            conversation_id=EXCLUDED.conversation_id,requested_model=EXCLUDED.requested_model,
            budget_cents=EXCLUDED.budget_cents,condition=EXCLUDED.condition,outcome=EXCLUDED.outcome,
            sold_at_search=inventory_demand.sold_at_search OR EXCLUDED.sold_at_search,last_seen_at=now()
          RETURNING id::text`,
            [
              input.dealerId,
              conversation.contactId,
              input.conversationId,
              input.requested,
              key,
              budgetCents,
              input.condition,
              proposed ? "alternative_proposed" : "no_match",
              sold,
            ],
          )
        ).rows[0];
        return { kind: "recorded" as const, id: row!.id };
      });
      if (result.kind === "missing") {
        response
          .status(404)
          .json({ error: "No encontramos una conversación asignada en este dealer." });
        return;
      }
      response.json(result);
    } catch {
      if (!response.headersSent)
        response.status(500).json({ error: "No pudimos registrar la demanda." });
    }
  }

  async list(request: Request, response: Response): Promise<void> {
    try {
      const user = await dealerUser(this.pool, request, response);
      if (!user) return;
      const dealerId = typeof request.query.dealerId === "string" ? request.query.dealerId : "";
      if (!UUID.test(dealerId) || !(await isMember(this.pool, user.id, dealerId))) {
        response.status(403).json({ error: "No tienes acceso a este dealer." });
        return;
      }
      const advisorId = (await isTenantAdvisor(this.pool, user.id, dealerId)) ? user.id : null;
      const units = await listAvailableInventory(this.pool, dealerId);
      const rows = await withTenant(
        this.pool,
        dealerId,
        async (client) =>
          (
            await client.query<DemandRow>(
              `
        SELECT d.id::text,d.contact_id::text AS "contactId",d.conversation_id::text AS "conversationId",
          d.requested_model AS "requestedModel",d.model_key AS "modelKey",d.budget_cents::text AS "budgetCents",
          d.condition,d.outcome,d.sold_at_search AS "soldAtSearch",d.last_seen_at AS "lastSeenAt",
          COALESCE(NULLIF(c.display_name,''),c.phone,c.email,'Contacto') AS "contactName",c.consent_state AS "consentState",
          cv.state AS "conversationState",cv.assigned_user_id::text AS "assignedUserId",o.id::text AS "opportunityId"
        FROM public.inventory_demand d JOIN public.contacts c ON c.tenant_id=d.tenant_id AND c.id=d.contact_id
        JOIN public.conversations cv ON cv.tenant_id=d.tenant_id AND cv.id=d.conversation_id
        LEFT JOIN LATERAL (SELECT id FROM public.opportunities o WHERE o.tenant_id=d.tenant_id
          AND o.contact_id=d.contact_id AND o.archived_at IS NULL AND o.stage IN ('new','working','closing')
          ORDER BY o.updated_at DESC LIMIT 1) o ON true
        WHERE d.tenant_id=$1::uuid AND ($2::uuid IS NULL OR cv.assigned_user_id=$2::uuid)
        ORDER BY d.last_seen_at DESC LIMIT 250`,
              [dealerId, advisorId],
            )
          ).rows,
      );
      const items = rows.map((row) => {
        const unit = units.find((item) =>
          matches(item, row.modelKey, Number(row.budgetCents), row.condition),
        );
        return {
          id: row.id,
          contactId: row.contactId,
          contactName: row.contactName,
          requestedModel: row.requestedModel,
          outcome: row.outcome,
          soldAtSearch: row.soldAtSearch,
          lastSeenAt: row.lastSeenAt,
          stockMatch: unit
            ? { vin: unit.vin, priceCents: unit.priceCents, currency: unit.currency }
            : null,
          canCreateTask: Boolean(
            unit &&
            row.opportunityId &&
            row.assignedUserId &&
            row.conversationState === "open" &&
            row.consentState === "granted",
          ),
        };
      });
      const summary = await withTenant(
        this.pool,
        dealerId,
        async (client) =>
          (
            await client.query(
              `
        SELECT max(d.requested_model) AS model,count(*)::int AS "uniqueContacts",
          count(*) FILTER (WHERE d.outcome='no_match')::int AS "noMatch",
          count(*) FILTER (WHERE d.outcome='alternative_proposed')::int AS "withAlternative",
          count(*) FILTER (WHERE d.sold_at_search)::int AS "soldAtSearch"
        FROM public.inventory_demand d
        JOIN public.conversations cv ON cv.tenant_id=d.tenant_id AND cv.id=d.conversation_id
        WHERE d.tenant_id=$1::uuid AND ($2::uuid IS NULL OR cv.assigned_user_id=$2::uuid)
        GROUP BY d.model_key ORDER BY count(*) DESC,d.model_key`,
              [dealerId, advisorId],
            )
          ).rows,
      );
      response.json({ items, summary });
    } catch {
      if (!response.headersSent)
        response.status(500).json({ error: "No pudimos consultar la demanda." });
    }
  }

  async createTask(request: Request, response: Response): Promise<void> {
    try {
      const user = await dealerUser(this.pool, request, response);
      if (!user) return;
      const dealerId = typeof request.query.dealerId === "string" ? request.query.dealerId : "";
      const demandId = typeof request.params.demandId === "string" ? request.params.demandId : "";
      if (
        !UUID.test(dealerId) ||
        !UUID.test(demandId) ||
        !(await isMember(this.pool, user.id, dealerId))
      ) {
        response.status(403).json({ error: "No tienes acceso a esta demanda." });
        return;
      }
      const advisorId = (await isTenantAdvisor(this.pool, user.id, dealerId)) ? user.id : null;
      const units = await listAvailableInventory(this.pool, dealerId);
      const result = await withTenant(this.pool, dealerId, async (client) => {
        const row = (
          await client.query<DemandRow>(
            `SELECT d.id::text,d.contact_id::text AS "contactId",d.conversation_id::text AS "conversationId",
          d.requested_model AS "requestedModel",d.model_key AS "modelKey",d.budget_cents::text AS "budgetCents",
          d.condition,c.consent_state AS "consentState",cv.assigned_user_id::text AS "assignedUserId",
          o.id::text AS "opportunityId" FROM public.inventory_demand d
          JOIN public.contacts c ON c.tenant_id=d.tenant_id AND c.id=d.contact_id
          JOIN public.conversations cv ON cv.tenant_id=d.tenant_id AND cv.id=d.conversation_id AND cv.state='open'
          LEFT JOIN LATERAL (SELECT id FROM public.opportunities o WHERE o.tenant_id=d.tenant_id
            AND o.contact_id=d.contact_id AND o.archived_at IS NULL AND o.stage IN ('new','working','closing')
            ORDER BY o.updated_at DESC LIMIT 1) o ON true
          WHERE d.tenant_id=$1::uuid AND d.id=$2::uuid AND ($3::uuid IS NULL OR cv.assigned_user_id=$3::uuid)
          FOR UPDATE OF d`,
            [dealerId, demandId, advisorId],
          )
        ).rows[0];
        if (!row || !row.opportunityId || !row.assignedUserId || row.consentState !== "granted")
          return null;
        const unit = units.find((item) =>
          matches(item, row.modelKey, Number(row.budgetCents), row.condition),
        );
        if (
          !unit ||
          !(await revalidateInventoryOfferWithinTransaction(client, dealerId, unit.proof)).valid
        )
          return null;
        const task = (
          await client.query<{ id: string }>(
            `INSERT INTO public.crm_tasks
          (tenant_id,contact_id,source_entity_type,source_entity_id,title,description,assigned_user_id,automation_reference_id,created_by_user_id)
          VALUES ($1::uuid,$2::uuid,'opportunity',$3::uuid,$4,$5,$6::uuid,$7,$8::uuid)
          ON CONFLICT (tenant_id,automation_reference_id) WHERE automation_reference_id IS NOT NULL
          DO UPDATE SET updated_at=public.crm_tasks.updated_at RETURNING id::text`,
            [
              dealerId,
              row.contactId,
              row.opportunityId,
              `Revisar stock de ${row.requestedModel}`,
              `Unidad compatible ${unit.vin}. Verificar de nuevo antes de ofrecerla; no se envió mensaje.`,
              row.assignedUserId,
              `inventory-demand:${row.id}:${unit.vin}`,
              user.id,
            ],
          )
        ).rows[0];
        return { taskId: task!.id };
      });
      if (!result) {
        response
          .status(409)
          .json({ error: "Falta stock vigente, oportunidad abierta, permiso o asesor asignado." });
        return;
      }
      response.json(result);
    } catch {
      if (!response.headersSent) response.status(500).json({ error: "No pudimos crear la tarea." });
    }
  }
}
