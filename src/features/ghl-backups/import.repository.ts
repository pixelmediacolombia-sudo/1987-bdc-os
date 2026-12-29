import { matchesImportSnapshot } from "./import-snapshot";
import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { withTenant } from "@/features/identity/infrastructure/persistence/postgres/tenant-transaction";
import { BackupError, checksum, validateBundle, type BackupBundle } from "./backup-contract";
import { planImport, OPERATIONAL } from "./import-contract";

const tables: Record<string, string> = {
  contacts: "contacts",
  conversations: "conversations",
  messages: "messages",
  appointments: "appointments",
};
type Item = {
  kind: string;
  source_id: string;
  destination_id: string;
  source_data: Record<string, unknown>;
  destination_snapshot: unknown;
};
const summary = `SELECT id::text,backup_id::text AS "backupId",status,report,created_at AS "createdAt",rolled_back_at AS "rolledBackAt" FROM public.ghl_import_batches WHERE tenant_id=$1`;

async function notify(client: PoolClient, dealerId: string, reference: string, status: string) {
  await client.query(
    `INSERT INTO public.crm_notifications(tenant_id,recipient_user_id,title,body,automation_reference_id)
    SELECT m.tenant_id,m.user_id,$2,$3,$4||m.user_id::text FROM public.user_tenant_memberships m JOIN public.app_users u ON u.id=m.user_id
    WHERE m.tenant_id=$1 AND m.role='manager' AND u.status='active'
    ON CONFLICT(tenant_id,automation_reference_id) DO NOTHING`,
    [
      dealerId,
      `APX-G02 QA · ${status}`,
      "El administrador global registró el resultado de una operación QA local de importación. Consulta Configuración → Respaldo GHL. No se activaron canales, recordatorios ni workflows. No acredita migración real de GHL.",
      `apx-g02-qa:${reference}:`,
    ],
  );
  return (
    await client.query(
      "SELECT EXISTS(SELECT 1 FROM public.crm_notifications WHERE tenant_id=$1 AND automation_reference_id LIKE $2) AS recorded",
      [dealerId, `apx-g02-qa:${reference}:%`],
    )
  ).rows[0].recorded as boolean;
}

async function admin(client: PoolClient, actorId: string) {
  if (
    !(
      await client.query(
        "SELECT 1 FROM public.app_users WHERE id=$1 AND account_type='admin' AND status='active'",
        [actorId],
      )
    ).rowCount
  )
    throw new BackupError("Solo el administrador global puede operar la importación.", 403);
}

async function source(
  client: PoolClient,
  dealerId: string,
  backupId: string,
): Promise<BackupBundle> {
  const row = (
    await client.query(
      "SELECT bundle,checksum FROM public.ghl_backups WHERE tenant_id=$1 AND id=$2",
      [dealerId, backupId],
    )
  ).rows[0];
  if (!row) throw new BackupError("No encontramos este respaldo en el dealer.", 404);
  if (checksum(row.bundle) !== row.checksum)
    throw new BackupError("La integridad del archivo no coincide.", 409);
  return validateBundle(row.bundle, dealerId);
}

async function ownersFor(client: PoolClient, dealerId: string) {
  const rows = (
    await client.query(
      "SELECT lower(u.email) AS email,u.id::text FROM public.user_tenant_memberships m JOIN public.app_users u ON u.id=m.user_id WHERE m.tenant_id=$1 AND u.status='active'",
      [dealerId],
    )
  ).rows;
  return Object.fromEntries(rows.map((row) => [row.email, row.id])) as Record<string, string>;
}

async function preview(client: PoolClient, dealerId: string, backupId: string) {
  const bundle = await source(client, dealerId, backupId),
    owners = await ownersFor(client, dealerId),
    plan = planImport(bundle, owners);
  const previous =
    (await client.query(summary + " AND backup_id=$2", [dealerId, backupId])).rows[0] ?? null;
  const claims = (
    await client.query(
      "SELECT kind,source_id,batch_id::text FROM public.ghl_import_records WHERE tenant_id=$1 AND location_id=$2",
      [dealerId, bundle.locationId],
    )
  ).rows;
  for (const kind of Object.keys(bundle.collections) as (keyof BackupBundle["collections"])[])
    for (const record of bundle.collections[kind].records) {
      if (
        claims.some(
          (c) => c.kind === kind && c.source_id === record.id && c.batch_id !== previous?.id,
        )
      )
        plan.errors.push({
          kind,
          sourceId: record.id,
          code: "source_claimed",
          detail: "El origen ya pertenece a otro lote. Conciliar antes de importar.",
        });
    }
  plan.canImport = plan.errors.length === 0 && previous?.status !== "rolled_back";
  return { bundle, owners, plan, previous };
}

async function itemsFor(client: PoolClient, dealerId: string, batchId: string): Promise<Item[]> {
  return (
    await client.query(
      "SELECT kind,source_id,destination_id::text,source_data,destination_snapshot FROM public.ghl_import_records WHERE tenant_id=$1 AND batch_id=$2 ORDER BY kind,source_id",
      [dealerId, batchId],
    )
  ).rows;
}

async function reconcile(client: PoolClient, dealerId: string, batchId: string) {
  const items = await itemsFor(client, dealerId, batchId),
    differences: { kind: string; sourceId: string; reason: string }[] = [];
  for (const item of items) {
    const table = tables[item.kind];
    if (!table) continue;
    const row = (
      await client.query(
        `SELECT to_jsonb(r) AS snapshot FROM public.${table} r WHERE tenant_id=$1 AND id=$2`,
        [dealerId, item.destination_id],
      )
    ).rows[0];
    if (!row || !matchesImportSnapshot(item.kind, row.snapshot, item.destination_snapshot))
      differences.push({
        kind: item.kind,
        sourceId: item.source_id,
        reason: row ? "modified" : "missing",
      });
  }
  return {
    matched: items.filter((i) => tables[i.kind]).length - differences.length,
    differences,
    idMap: items.map((i) => ({
      kind: i.kind,
      sourceId: i.source_id,
      destinationId: i.destination_id,
      action: tables[i.kind] ? "import" : i.kind === "users" ? "map" : "metadata",
    })),
  };
}

export class GhlImportRepository {
  constructor(private readonly pool: Pool) {}

  async list(dealerId: string) {
    return withTenant(
      this.pool,
      dealerId,
      async (c) =>
        (await c.query(summary + " ORDER BY created_at DESC,id LIMIT 50", [dealerId])).rows,
    );
  }

  async preview(dealerId: string, backupId: string) {
    return withTenant(this.pool, dealerId, async (c) => {
      const { bundle, plan, previous } = await preview(c, dealerId, backupId);
      return { backupId, checksum: checksum(bundle), ...plan, previous };
    });
  }

  async details(dealerId: string, batchId: string) {
    return withTenant(this.pool, dealerId, async (c) => {
      const batch = (await c.query(summary + " AND id=$2", [dealerId, batchId])).rows[0];
      if (!batch) throw new BackupError("No encontramos este lote en el dealer.", 404);
      return {
        ...batch,
        reconciliation: batch.status === "imported" ? await reconcile(c, dealerId, batchId) : null,
      };
    });
  }

  async execute(dealerId: string, actorId: string, backupId: string, expectedChecksum: string) {
    try {
      return await withTenant(this.pool, dealerId, async (c) => {
        await admin(c, actorId);
        // Serialize imports and rollback per dealer, including differing archives of the same source.
        await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
          `ghl-import:${dealerId}`,
        ]);
        const { bundle, owners, plan, previous } = await preview(c, dealerId, backupId);
        if (checksum(bundle) !== expectedChecksum)
          throw new BackupError(
            "La vista previa no corresponde al archivo actual. Revisa de nuevo.",
            409,
          );
        if (previous?.status === "imported")
          return {
            ...previous,
            reused: true,
            reconciliation: await reconcile(c, dealerId, previous.id),
          };
        if (!plan.canImport)
          throw new BackupError(
            "La vista previa contiene rechazos o el lote ya fue revertido. No se escribió ningún registro.",
            409,
          );
        await c.query("SELECT set_config('app.history_import','true',true)");
        const batchId = previous?.id ?? randomUUID();
        const report = {
          collections: plan.collections,
          warnings: plan.warnings,
          operationalRecords: 0,
          metadataRecords: 0,
          externalActions: 0,
          managerNotificationRecorded: false,
        };
        await c.query(
          `INSERT INTO public.ghl_import_batches(id,tenant_id,backup_id,status,report,created_by) VALUES($1,$2,$3,'imported',$4,$5)
          ON CONFLICT(tenant_id,backup_id) DO UPDATE SET status='imported',report=EXCLUDED.report,created_by=EXCLUDED.created_by`,
          [batchId, dealerId, backupId, JSON.stringify(report), actorId],
        );
        const ids = new Map<string, string>(),
          ownerIds = new Map<string, string>();
        const dest = (kind: string, id: unknown) => {
          const result = ids.get(`${kind}:${String(id)}`);
          if (!result) throw new BackupError("Referencia de destino sin resolver.", 409);
          return result;
        };
        for (const kind of [...OPERATIONAL, "consents", "origins", "users"] as const)
          for (const r of bundle.collections[kind].records)
            ids.set(
              `${kind}:${r.id}`,
              kind === "users" ? owners[String(r.data.email).toLowerCase()]! : randomUUID(),
            );
        for (const r of bundle.collections.users.records) ownerIds.set(r.id, dest("users", r.id));
        const stamp = (d: Record<string, unknown>) => d.createdAt ?? bundle.capturedAt;
        const external = (id: string) => `manual:qa-import:${bundle.locationId}:${id}`;
        for (const r of bundle.collections.contacts.records) {
          const d = r.data,
            consent = bundle.collections.consents.records.find((s) => s.data.contactId === r.id)
              ?.data.granted;
          await c.query(
            `INSERT INTO public.contacts(id,tenant_id,provider_contact_id,display_name,phone,email,preferred_language,consent_state,created_at,updated_at)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$9)`,
            [
              dest("contacts", r.id),
              dealerId,
              external(r.id),
              d.name,
              d.phone ?? null,
              d.email ?? null,
              d.preferredLanguage ?? "unknown",
              consent === true ? "granted" : consent === false ? "denied" : "unknown",
              stamp(d),
            ],
          );
        }
        for (const r of bundle.collections.conversations.records) {
          const d = r.data;
          await c.query(
            `INSERT INTO public.conversations(id,tenant_id,contact_id,provider_conversation_id,channel,owner,state,last_activity,assigned_user_id,history_imported)
            VALUES($1,$2,$3,$4,$5,'human','open',$6,$7,true)`,
            [
              dest("conversations", r.id),
              dealerId,
              dest("contacts", d.contactId),
              external(r.id),
              d.channel,
              stamp(d),
              ownerIds.get(String(d.ownerId)),
            ],
          );
        }
        for (const r of bundle.collections.messages.records) {
          const d = r.data;
          await c.query(
            `INSERT INTO public.messages(id,tenant_id,conversation_id,external_id,direction,sender_type,content,status,created_at)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
            [
              dest("messages", r.id),
              dealerId,
              dest("conversations", d.conversationId),
              external(r.id),
              d.direction,
              d.direction === "inbound" ? "client" : "agent",
              d.body,
              d.status ?? (d.direction === "inbound" ? "received" : "not_sent"),
              stamp(d),
            ],
          );
        }
        for (const r of bundle.collections.appointments.records) {
          const d = r.data;
          await c.query(
            `INSERT INTO public.appointments(id,tenant_id,contact_id,assigned_user_id,title,starts_at,ends_at,status,created_at,updated_at,reminder_minutes,reminder_at)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$9,NULL,NULL)`,
            [
              dest("appointments", r.id),
              dealerId,
              dest("contacts", d.contactId),
              ownerIds.get(String(d.ownerId)),
              d.title,
              d.startsAt,
              d.endsAt,
              d.status,
              stamp(d),
            ],
          );
        }
        for (const kind of [...OPERATIONAL, "consents", "origins", "users"] as const)
          for (const r of bundle.collections[kind].records) {
            const table = tables[kind],
              snapshot = table
                ? (
                    await c.query(
                      `SELECT to_jsonb(r) AS snapshot FROM public.${table} r WHERE tenant_id=$1 AND id=$2`,
                      [dealerId, dest(kind, r.id)],
                    )
                  ).rows[0].snapshot
                : null;
            await c.query(
              "INSERT INTO public.ghl_import_records(tenant_id,batch_id,location_id,kind,source_id,destination_id,source_data,destination_snapshot) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
              [
                dealerId,
                batchId,
                bundle.locationId,
                kind,
                r.id,
                dest(kind, r.id),
                JSON.stringify(r.data),
                snapshot ? JSON.stringify(snapshot) : null,
              ],
            );
            if (table) report.operationalRecords++;
            else if (kind !== "users") report.metadataRecords++;
          }
        report.managerNotificationRecorded = await notify(
          c,
          dealerId,
          `${batchId}:imported`,
          "importación conciliada",
        );
        await c.query(
          "UPDATE public.ghl_import_batches SET report=$3 WHERE tenant_id=$1 AND id=$2",
          [dealerId, batchId, JSON.stringify(report)],
        );
        return {
          id: batchId,
          backupId,
          status: "imported",
          report,
          reused: false,
          reconciliation: await reconcile(c, dealerId, batchId),
        };
      });
    } catch (error) {
      // Failure reporting commits separately from the transaction that made no operational writes.
      await withTenant(this.pool, dealerId, async (c) => {
        await admin(c, actorId);
        if (
          !(
            await c.query("SELECT 1 FROM public.ghl_backups WHERE tenant_id=$1 AND id=$2", [
              dealerId,
              backupId,
            ])
          ).rowCount
        )
          return;
        const report = {
          error: "La operación no se completó. No se conservaron escrituras parciales.",
          operationalRecords: 0,
          externalActions: 0,
        };
        await c.query(
          `INSERT INTO public.ghl_import_batches(tenant_id,backup_id,status,report,created_by) VALUES($1,$2,'failed',$3,$4) ON CONFLICT(tenant_id,backup_id) DO NOTHING`,
          [dealerId, backupId, JSON.stringify(report), actorId],
        );
        await notify(c, dealerId, `${backupId}:failed`, "importación rechazada");
      }).catch(() => undefined);
      throw error;
    }
  }

  async rollback(dealerId: string, actorId: string, batchId: string) {
    try {
      return await withTenant(this.pool, dealerId, async (c) => {
        await admin(c, actorId);
        await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
          `ghl-import:${dealerId}`,
        ]);
        const batch = (await c.query(summary + " AND id=$2 FOR UPDATE", [dealerId, batchId]))
          .rows[0];
        if (!batch) throw new BackupError("No encontramos este lote en el dealer.", 404);
        if (batch.status === "rolled_back") return { ...batch, reused: true };
        if (batch.status !== "imported")
          throw new BackupError("Solo puede revertirse un lote importado.", 409);
        const items = await itemsFor(c, dealerId, batchId),
          byTable: Record<string, string[]> = {};
        const mediaDependency = await c.query(
          "SELECT 1 FROM public.conversation_media_files WHERE tenant_id=$1 AND conversation_id=ANY($2::uuid[]) LIMIT 1",
          [
            dealerId,
            items
              .filter((item) => item.kind === "conversations")
              .map((item) => item.destination_id),
          ],
        );
        if (mediaDependency.rowCount)
          throw new BackupError(
            "Reversión bloqueada: hay archivos conservados o cargas nuevas en las conversaciones del lote.",
            409,
          );
        const assistanceDependency = await c.query(
          "SELECT 1 FROM public.conversation_assistance WHERE tenant_id=$1 AND conversation_id=ANY($2::uuid[]) LIMIT 1",
          [
            dealerId,
            items
              .filter((item) => item.kind === "conversations")
              .map((item) => item.destination_id),
          ],
        );
        if (assistanceDependency.rowCount)
          throw new BackupError(
            "Reversión bloqueada: hay cambios de atención posteriores a la importación.",
            409,
          );
        for (const item of items) {
          const table = tables[item.kind];
          if (!table) continue;
          (byTable[table] ??= []).push(item.destination_id);
          const row = (
            await c.query(
              `SELECT to_jsonb(r) AS snapshot FROM public.${table} r WHERE tenant_id=$1 AND id=$2 FOR UPDATE`,
              [dealerId, item.destination_id],
            )
          ).rows[0];
          if (!row || !matchesImportSnapshot(item.kind, row.snapshot, item.destination_snapshot))
            throw new BackupError(
              "Reversión bloqueada: hay registros modificados o ausentes. Se conserva todo el lote.",
              409,
            );
        }
        if (
          (await c.query("SELECT public.ghl_import_has_external_refs($1) AS blocked", [batchId]))
            .rows[0].blocked
        )
          throw new BackupError(
            "Reversión bloqueada: existen registros vinculados posteriores al lote. Se conserva todo.",
            409,
          );
        for (const kind of ["messages", "appointments", "conversations", "contacts"]) {
          const table = tables[kind]!;
          await c.query(`DELETE FROM public.${table} WHERE tenant_id=$1 AND id=ANY($2::uuid[])`, [
            dealerId,
            byTable[table] ?? [],
          ]);
        }
        await c.query(
          "UPDATE public.ghl_import_batches SET status='rolled_back',rolled_back_at=now() WHERE tenant_id=$1 AND id=$2",
          [dealerId, batchId],
        );
        // Retain provenance, source claims and snapshots for audit. A reverted batch is terminal.
        await notify(c, dealerId, `${batchId}:rolled_back`, "lote revertido");
        return { ...batch, status: "rolled_back", reused: false };
      });
    } catch (error) {
      await withTenant(this.pool, dealerId, async (c) => {
        await admin(c, actorId);
        if (
          (
            await c.query("SELECT 1 FROM public.ghl_import_batches WHERE tenant_id=$1 AND id=$2", [
              dealerId,
              batchId,
            ])
          ).rowCount
        )
          await notify(c, dealerId, `${batchId}:rollback-blocked`, "reversión bloqueada");
      }).catch(() => undefined);
      throw error;
    }
  }
}
