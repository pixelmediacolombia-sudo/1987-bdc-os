import { operationChecks } from "./operation-comparison";
import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { withTenant } from "@/features/identity/infrastructure/persistence/postgres/tenant-transaction";
import {
  BackupError,
  checksum,
  kinds,
  parseOperations,
  planOperations,
  type OperationBundle,
} from "./operation-contract";
import { operationQa } from "./operation-qa";

const tables: Record<string, string> = {
  contacts: "contacts",
  opportunities: "opportunities",
  appointments: "appointments",
  tasks: "crm_tasks",
  evidence: "appointment_evidence",
};
type Batch = {
  id: string;
  location_id: string;
  checksum: string;
  bundle: OperationBundle;
  status: string;
  created_at: string;
  rolled_back_at: string | null;
};
type RecordRow = {
  kind: string;
  source_id: string;
  destination_id: string;
  snapshot: Record<string, unknown>;
};

export class OperationRepository {
  constructor(private readonly pool: Pool) {}

  private async actor(c: PoolClient, id: string) {
    if (
      !(
        await c.query(
          "SELECT 1 FROM public.app_users WHERE id=$1 AND account_type='admin' AND status='active'",
          [id],
        )
      ).rowCount
    )
      throw new BackupError("Solo el administrador global opera la migración.", 403);
  }

  private async plan(c: PoolClient, tenant: string, b: OperationBundle) {
    const users = (
      await c.query(
        "SELECT lower(u.email) AS email,u.id::text FROM public.app_users u JOIN public.user_tenant_memberships m ON m.user_id=u.id WHERE m.tenant_id=$1 AND u.status='active' AND u.account_type='user'",
        [tenant],
      )
    ).rows;
    const owners = Object.fromEntries(users.map((u) => [u.email, u.id])) as Record<string, string>;
    const stages = (
      await c.query("SELECT stage_key FROM public.opportunity_stages WHERE tenant_id=$1", [tenant])
    ).rows.map((s) => s.stage_key);
    const plan = planOperations(b, owners, stages);
    const previous = (
      await c.query<Batch>(
        "SELECT * FROM public.ghl_operation_batches WHERE tenant_id=$1 AND location_id=$2",
        [tenant, b.locationId],
      )
    ).rows[0];
    if (previous && (previous.checksum !== plan.checksum || previous.status === "rolled_back")) {
      plan.issues.push({
        kind: "batch",
        sourceId: b.locationId,
        code: "source_conflict",
        detail:
          "El origen ya pertenece a otro contenido o a un lote revertido. Conservamos sus registros.",
      });
      plan.canImport = false;
    }
    return { ...plan, previous: previous ? { id: previous.id, status: previous.status } : null };
  }

  async demo(tenant: string) {
    return operationQa(tenant);
  }

  async preview(tenant: string, input: unknown) {
    const b = parseOperations(input, tenant);
    return withTenant(this.pool, tenant, (c) => this.plan(c, tenant, b));
  }

  async list(tenant: string) {
    return withTenant(this.pool, tenant, async (c) =>
      (
        await c.query<Batch>(
          "SELECT * FROM public.ghl_operation_batches WHERE tenant_id=$1 ORDER BY created_at DESC,id LIMIT 50",
          [tenant],
        )
      ).rows.map((b) => this.summary(b)),
    );
  }

  private summary(b: Batch) {
    return {
      id: b.id,
      locationId: b.location_id,
      locationName: b.bundle.locationName,
      status: b.status,
      checksum: b.checksum,
      createdAt: b.created_at,
      rolledBackAt: b.rolled_back_at,
      timezone: b.bundle.timezone,
      counts: kinds.map((kind) => ({ kind, count: b.bundle.records[kind].length })),
      externalActions: 0,
    };
  }

  private async rows(c: PoolClient, tenant: string, b: Batch, lock = false) {
    const records = (
      await c.query<RecordRow>(
        "SELECT * FROM public.ghl_operation_records WHERE tenant_id=$1 AND batch_id=$2 ORDER BY kind,source_id",
        [tenant, b.id],
      )
    ).rows;
    const ids = new Map(records.map((r) => [r.kind + ":" + r.source_id, r.destination_id]));
    const emails = new Map<string, string>(
      (
        await c.query("SELECT id::text,email FROM public.app_users WHERE id=ANY($1::uuid[])", [
          records.map((r) => r.snapshot.assigned_user_id).filter(Boolean),
        ])
      ).rows.map((u) => [u.id, u.email]),
    );
    const result = [];
    for (const r of records) {
      const table = tables[r.kind];
      if (!table) throw new BackupError("Tipo de registro no admitido.", 409);
      const column = r.kind === "evidence" ? "appointment_id" : "id";
      const actual =
        (
          await c.query(
            `SELECT to_jsonb(r) AS data FROM public.${table} r WHERE tenant_id=$1 AND ${column}=$2${lock ? " FOR UPDATE" : ""}`,
            [tenant, r.destination_id],
          )
        ).rows[0]?.data ?? null;
      const expected =
        b.bundle.records[
          r.kind === "evidence" ? "appointments" : (r.kind as keyof OperationBundle["records"])
        ].find((x) => x.id === r.source_id)?.data ?? {};
      const checks = operationChecks(b.bundle, r.kind, r.source_id, actual, ids, emails);
      result.push({
        kind: r.kind,
        sourceId: r.source_id,
        destinationId: r.destination_id,
        expected,
        actual,
        checks,
        matches:
          actual !== null &&
          checksum(actual) === checksum(r.snapshot) &&
          checks.every((c) => c.matches),
      });
    }
    return result;
  }

  async details(tenant: string, id: string) {
    return withTenant(this.pool, tenant, async (c) => {
      const b = (
        await c.query<Batch>(
          "SELECT * FROM public.ghl_operation_batches WHERE tenant_id=$1 AND id=$2",
          [tenant, id],
        )
      ).rows[0];
      if (!b) throw new BackupError("No encontramos este lote en el dealer.", 404);
      return {
        ...this.summary(b),
        stages: b.bundle.stages,
        calendars: b.bundle.calendars,
        sourceUsers: b.bundle.users,
        rows: b.status === "imported" ? await this.rows(c, tenant, b) : [],
        source: b.bundle,
      };
    });
  }

  async execute(tenant: string, actor: string, input: unknown, expectedChecksum: string) {
    const b = parseOperations(input, tenant);
    return withTenant(this.pool, tenant, async (c) => {
      await this.actor(c, actor);
      await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
        `ghl-operations:${tenant}`,
      ]);
      const plan = await this.plan(c, tenant, b);
      if (plan.checksum !== expectedChecksum || !plan.canImport)
        throw new BackupError("Actualiza y corrige la vista previa antes de importar.", 409);
      if (plan.previous) return { id: plan.previous.id, reused: true };
      await c.query("SELECT set_config('app.history_import','true',true)");
      const batch = (
        await c.query<Batch>(
          "INSERT INTO public.ghl_operation_batches(tenant_id,location_id,checksum,bundle,status,created_by) VALUES($1,$2,$3,$4,'imported',$5) RETURNING *",
          [tenant, b.locationId, plan.checksum, JSON.stringify(b), actor],
        )
      ).rows[0]!;
      const ids = new Map<string, string>();
      for (const k of kinds) for (const r of b.records[k]) ids.set(k + ":" + r.id, randomUUID());
      const dest = (kind: string, id: string) => {
        const d = ids.get(kind + ":" + id);
        if (!d) throw new BackupError("Referencia de destino no resuelta.", 409);
        return d;
      };
      const owner = (id: string) => plan.owners.find((u) => u.id === id)!.destinationId;
      for (const r of b.records.contacts) {
        const d = r.data;
        await c.query(
          "INSERT INTO public.contacts(id,tenant_id,provider_contact_id,display_name,phone,email,consent_state,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,'unknown',$7,$8)",
          [
            dest("contacts", r.id),
            tenant,
            `manual:qa-g07:${b.locationId}:${r.id}`,
            d.name,
            d.phone ?? null,
            d.email ?? null,
            d.createdAt,
            d.updatedAt,
          ],
        );
      }
      for (const r of b.records.opportunities) {
        const d = r.data;
        await c.query(
          `INSERT INTO public.opportunities(id,tenant_id,contact_id,title,contact_name,contact_phone,stage,assigned_user_id,amount_cents,currency_code,expected_close_date,notes,next_action,next_action_at,created_by_user_id,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
          [
            dest("opportunities", r.id),
            tenant,
            dest("contacts", d.contactId),
            d.title,
            b.records.contacts.find((x) => x.id === d.contactId)!.data.name,
            b.records.contacts.find((x) => x.id === d.contactId)!.data.phone ?? null,
            b.stages.find((s) => s.id === d.stageId)!.targetKey,
            owner(d.ownerId),
            d.amountCents,
            d.currency,
            d.expectedCloseDate ?? null,
            d.notes ?? null,
            d.nextAction ?? null,
            d.nextActionAt ?? null,
            actor,
            d.createdAt,
            d.updatedAt,
          ],
        );
      }
      for (const r of b.records.appointments) {
        const d = r.data;
        await c.query(
          `INSERT INTO public.appointments(id,tenant_id,contact_id,opportunity_id,assigned_user_id,title,starts_at,ends_at,status,location,notes,vehicle_vin,reminder_minutes,reminder_at,created_by_user_id,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,NULL,NULL,$13,$14,$15)`,
          [
            dest("appointments", r.id),
            tenant,
            dest("contacts", d.contactId),
            d.opportunityId ? dest("opportunities", d.opportunityId) : null,
            owner(d.ownerId),
            d.title,
            d.startsAt,
            d.endsAt,
            d.status,
            d.location ?? null,
            d.notes ?? null,
            d.vehicleVin ?? null,
            actor,
            d.createdAt,
            d.updatedAt,
          ],
        );
        if (d.arrival || d.sale)
          await c.query(
            `INSERT INTO public.appointment_evidence(appointment_id,tenant_id,arrival_at,arrival_source,arrival_reference,sale_at,sale_source,sale_folio,recorded_by_user_id,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
            [
              dest("appointments", r.id),
              tenant,
              d.arrival?.at ?? null,
              d.arrival ? "qa_import" : null,
              d.arrival?.reference ?? null,
              d.sale?.at ?? null,
              d.sale ? "qa_import" : null,
              d.sale?.reference ?? null,
              actor,
              d.updatedAt,
            ],
          );
      }
      for (const r of b.records.tasks) {
        const d = r.data;
        await c.query(
          `INSERT INTO public.crm_tasks(id,tenant_id,contact_id,source_entity_type,source_entity_id,title,description,status,assigned_user_id,due_at,completed_at,created_by_user_id,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
          [
            dest("tasks", r.id),
            tenant,
            dest("contacts", d.contactId),
            d.sourceKind,
            dest(
              d.sourceKind === "contact"
                ? "contacts"
                : d.sourceKind === "opportunity"
                  ? "opportunities"
                  : "appointments",
              d.sourceId,
            ),
            d.title,
            d.description ?? null,
            d.status,
            owner(d.ownerId),
            d.dueAt,
            d.completedAt ?? null,
            actor,
            d.createdAt,
            d.updatedAt,
          ],
        );
      }
      for (const kind of [...kinds, "evidence"])
        for (const r of b.records[
          kind === "evidence" ? "appointments" : (kind as keyof OperationBundle["records"])
        ]) {
          if (kind === "evidence" && !r.data.arrival && !r.data.sale) continue;
          const destination = dest(kind === "evidence" ? "appointments" : kind, r.id),
            column = kind === "evidence" ? "appointment_id" : "id";
          const snapshot = (
            await c.query(
              `SELECT to_jsonb(r) AS data FROM public.${tables[kind]} r WHERE tenant_id=$1 AND ${column}=$2`,
              [tenant, destination],
            )
          ).rows[0].data;
          await c.query(
            "INSERT INTO public.ghl_operation_records(tenant_id,batch_id,kind,source_id,destination_id,snapshot) VALUES($1,$2,$3,$4,$5,$6)",
            [tenant, batch.id, kind, r.id, destination, JSON.stringify(snapshot)],
          );
        }
      await this.notify(c, tenant, batch.id, "imported");
      return { id: batch.id, reused: false };
    });
  }

  async rollback(tenant: string, actor: string, id: string, expectedChecksum: string) {
    return withTenant(this.pool, tenant, async (c) => {
      await this.actor(c, actor);
      await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
        `ghl-operations:${tenant}`,
      ]);
      const b = (
        await c.query<Batch>(
          "SELECT * FROM public.ghl_operation_batches WHERE tenant_id=$1 AND id=$2 FOR UPDATE",
          [tenant, id],
        )
      ).rows[0];
      if (!b) throw new BackupError("No encontramos el lote.", 404);
      if (b.checksum !== expectedChecksum)
        throw new BackupError("La confirmación no corresponde al lote.", 409);
      if (b.status === "rolled_back") return { id, reused: true };
      await c.query("LOCK TABLE public.crm_tasks IN SHARE ROW EXCLUSIVE MODE");
      const rows = await this.rows(c, tenant, b, true);
      if (rows.some((r) => !r.matches))
        throw new BackupError(
          "Reversión bloqueada: hay cambios manuales o registros ausentes. Se conserva todo el lote.",
          409,
        );
      if (
        (await c.query("SELECT public.ghl_operations_has_external_refs($1) AS blocked", [id]))
          .rows[0].blocked
      )
        throw new BackupError(
          "Reversión bloqueada: existen vínculos posteriores al lote. Se conserva todo.",
          409,
        );
      await c.query("SELECT set_config('app.history_import','true',true)");
      for (const kind of ["tasks", "evidence", "appointments", "opportunities", "contacts"])
        await c.query(
          `DELETE FROM public.${tables[kind]} WHERE tenant_id=$1 AND ${kind === "evidence" ? "appointment_id" : "id"}=ANY($2::uuid[])`,
          [tenant, rows.filter((r) => r.kind === kind).map((r) => r.destinationId)],
        );
      await c.query(
        "UPDATE public.ghl_operation_batches SET status='rolled_back',rolled_back_at=now() WHERE tenant_id=$1 AND id=$2",
        [tenant, id],
      );
      await this.notify(c, tenant, id, "rolled_back");
      return { id, reused: false };
    });
  }

  private async notify(c: PoolClient, tenant: string, id: string, status: string) {
    await c.query(
      `INSERT INTO public.crm_notifications(tenant_id,recipient_user_id,title,body,automation_reference_id) SELECT m.tenant_id,m.user_id,$2,$3,$4||m.user_id::text FROM public.user_tenant_memberships m JOIN public.app_users u ON u.id=m.user_id WHERE m.tenant_id=$1 AND m.role='manager' AND u.status='active' ON CONFLICT(tenant_id,automation_reference_id) DO NOTHING`,
      [
        tenant,
        "APX-G07 QA · " + (status === "imported" ? "operación conciliada" : "lote revertido"),
        "El administrador registró una operación QA local de embudo, tareas y agenda. Consulta Respaldo GHL → Embudo, tareas y agenda. Sin recordatorios ni acciones externas; no acredita migración real.",
        `apx-g07-qa:${id}:${status}:`,
      ],
    );
  }
}
