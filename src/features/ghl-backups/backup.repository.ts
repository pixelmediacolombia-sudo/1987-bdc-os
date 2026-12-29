import type { Pool, PoolClient } from "pg";
import { withTenant } from "@/features/identity/infrastructure/persistence/postgres/tenant-transaction";
import {
  BackupError,
  checksum,
  inventory,
  validateBundle,
  type BackupBundle,
} from "./backup-contract";

const summarySql = `SELECT b.id::text,b.tenant_id::text AS "dealerId",b.location_id AS "locationId",b.location_name AS "locationName",b.captured_at AS "capturedAt",b.created_at AS "createdAt",b.checksum,b.inventory,r.checked_at AS "restoreCheckedAt" FROM public.ghl_backups b LEFT JOIN public.ghl_backup_restore_checks r ON r.backup_id=b.id AND r.tenant_id=b.tenant_id`;

async function notifyManagers(
  client: PoolClient,
  dealerId: string,
  backupId: string,
  event: "backup" | "restore",
) {
  const reference = `apx-g01-qa:${backupId}:${event}:`;
  const title =
    event === "backup"
      ? "APX-G01 QA · respaldo preparado"
      : "APX-G01 QA · ensayo aislado verificado";
  const body =
    event === "backup"
      ? "El administrador global preparó el archivo QA de tu dealer. Puedes consultar su inventario en Configuración → Respaldo GHL. El inventario real de GHL sigue pendiente; no se realizó una migración real."
      : "El administrador global verificó una restauración aislada del archivo QA. Contactos, mensajes, citas y workflows operativos se conservan. Puedes consultar el estado en Configuración → Respaldo GHL.";
  await client.query(
    `INSERT INTO public.crm_notifications (tenant_id,recipient_user_id,title,body,automation_reference_id)
    SELECT m.tenant_id,m.user_id,$2,$3,$4 || m.user_id::text FROM public.user_tenant_memberships m JOIN public.app_users u ON u.id=m.user_id
    WHERE m.tenant_id=$1 AND m.role='manager' AND u.status='active'
    ON CONFLICT (tenant_id,automation_reference_id) DO NOTHING`,
    [dealerId, title, body, reference],
  );
  return (
    Number(
      (
        await client.query(
          "SELECT count(*) AS total FROM public.crm_notifications WHERE tenant_id=$1 AND automation_reference_id LIKE $2",
          [dealerId, reference + "%"],
        )
      ).rows[0].total,
    ) > 0
  );
}

export class GhlBackupRepository {
  constructor(private readonly pool: Pool) {}

  async list(dealerId: string) {
    return withTenant(
      this.pool,
      dealerId,
      async (client) =>
        (
          await client.query(
            summarySql + " WHERE b.tenant_id=$1 ORDER BY b.created_at DESC,b.id LIMIT 50",
            [dealerId],
          )
        ).rows,
    );
  }

  async save(dealerId: string, actorId: string, input: unknown) {
    const bundle = validateBundle(input, dealerId),
      digest = checksum(bundle),
      report = inventory(bundle);
    return withTenant(this.pool, dealerId, async (client) => {
      if (
        !(
          await client.query(
            "SELECT 1 FROM public.app_users WHERE id=$1 AND account_type='admin' AND status='active'",
            [actorId],
          )
        ).rowCount
      )
        throw new BackupError(
          "Solo el administrador global puede preparar archivos de migración.",
          403,
        );
      await client.query(
        "INSERT INTO public.ghl_backup_sources (tenant_id,location_id,location_name) VALUES ($1,$2,$3) ON CONFLICT (tenant_id) DO NOTHING",
        [dealerId, bundle.locationId, bundle.locationName],
      );
      const source = (
        await client.query(
          "SELECT location_id FROM public.ghl_backup_sources WHERE tenant_id=$1 FOR UPDATE",
          [dealerId],
        )
      ).rows[0];
      if (source.location_id !== bundle.locationId)
        throw new BackupError(
          "Este dealer ya tiene otra subcuenta de origen. No se mezclan respaldos.",
          409,
        );
      const inserted = await client.query(
        "INSERT INTO public.ghl_backups (tenant_id,location_id,location_name,captured_at,checksum,bundle,inventory,created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (tenant_id,checksum) DO NOTHING RETURNING id",
        [
          dealerId,
          bundle.locationId,
          bundle.locationName,
          bundle.capturedAt,
          digest,
          JSON.stringify(bundle),
          JSON.stringify(report),
          actorId,
        ],
      );
      const backup = (
        await client.query(summarySql + " WHERE b.tenant_id=$1 AND b.checksum=$2", [
          dealerId,
          digest,
        ])
      ).rows[0];
      const managerNotificationRecorded = await notifyManagers(
        client,
        dealerId,
        backup.id,
        "backup",
      );
      return { backup, reused: inserted.rowCount === 0, managerNotificationRecorded };
    });
  }

  async bundle(dealerId: string, id: string): Promise<BackupBundle> {
    return withTenant(this.pool, dealerId, async (client) => {
      const row = (
        await client.query(
          "SELECT bundle,checksum FROM public.ghl_backups WHERE tenant_id=$1 AND id=$2",
          [dealerId, id],
        )
      ).rows[0];
      if (!row) throw new BackupError("No encontramos este respaldo en el dealer.", 404);
      if (checksum(row.bundle) !== row.checksum)
        throw new BackupError(
          "La integridad del respaldo no coincide. Conserva el archivo original.",
          409,
        );
      return row.bundle;
    });
  }

  async restoreCheck(dealerId: string, id: string) {
    return withTenant(this.pool, dealerId, async (client) => {
      const row = (
        await client.query(
          "SELECT bundle,checksum FROM public.ghl_backups WHERE tenant_id=$1 AND id=$2",
          [dealerId, id],
        )
      ).rows[0];
      if (!row) throw new BackupError("No encontramos este respaldo en el dealer.", 404);
      if (checksum(row.bundle) !== row.checksum)
        throw new BackupError(
          "La integridad del respaldo no coincide. No se realizó la restauración aislada.",
          409,
        );
      await client.query(
        "INSERT INTO public.ghl_backup_restore_checks (tenant_id,backup_id,checksum,restored_bundle) VALUES ($1,$2,$3,$4) ON CONFLICT (backup_id) DO NOTHING",
        [dealerId, id, row.checksum, JSON.stringify(row.bundle)],
      );
      const restored = (
        await client.query(
          'SELECT id::text,checksum,restored_bundle,checked_at AS "checkedAt" FROM public.ghl_backup_restore_checks WHERE tenant_id=$1 AND backup_id=$2',
          [dealerId, id],
        )
      ).rows[0];
      if (checksum(restored.restored_bundle) !== row.checksum || restored.checksum !== row.checksum)
        throw new BackupError("La copia restaurada no coincide con el respaldo.", 409);
      const result = inventory(restored.restored_bundle);
      const managerNotificationRecorded = await notifyManagers(client, dealerId, id, "restore");
      return {
        id: restored.id,
        backupId: id,
        checksum: row.checksum,
        checkedAt: restored.checkedAt,
        totalRecords: result.totalRecords,
        idMap: Object.fromEntries(
          Object.entries((restored.restored_bundle as BackupBundle).collections).map(
            ([kind, collection]) => [kind, collection.records.map((record) => record.id)],
          ),
        ),
        destination: "isolated_archive",
        operationalRecordWrites: 0,
        managerNotificationRecorded,
      };
    });
  }
}
