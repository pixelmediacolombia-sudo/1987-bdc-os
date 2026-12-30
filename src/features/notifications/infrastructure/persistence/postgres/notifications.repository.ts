import type { Pool } from "pg";
import {
  withTenant,
  withUser,
} from "@/features/identity/infrastructure/persistence/postgres/tenant-transaction";

export class NotificationsRepository {
  constructor(private readonly pool: Pool) {}

  async list(recipient: string, admin: boolean) {
    const scopes = await withUser(
      this.pool,
      recipient,
      async (client) =>
        (
          await client.query(
            admin
              ? "SELECT DISTINCT tenant_id::text FROM public.crm_notifications WHERE recipient_user_id=$1"
              : `SELECT tenant_id::text FROM public.user_tenant_memberships WHERE user_id=$1
               AND NOT EXISTS (SELECT 1 FROM public.user_tenant_memberships other WHERE other.user_id=$1 AND other.tenant_id<>user_tenant_memberships.tenant_id)`,
            [recipient],
          )
        ).rows,
    );
    const notifications: Record<string, any>[] = [];
    for (const scope of scopes) {
      const records = await withTenant(
        this.pool,
        scope.tenant_id,
        async (client) =>
          (
            await client.query(
              `SELECT n.id::text AS id,n.tenant_id::text AS "dealerId",t.dealer_name AS "dealerName",
            n.title,n.body,n.created_at AS "createdAt",n.read_at AS "readAt"
           FROM public.crm_notifications n JOIN public.tenants t ON t.dealer_id=n.tenant_id
           WHERE n.tenant_id=$1 AND n.recipient_user_id=$2 AND ($3::boolean OR t.status='active')
           ORDER BY n.created_at DESC,n.id DESC LIMIT 100`,
              [scope.tenant_id, recipient, admin],
            )
          ).rows,
      );
      notifications.push(...records);
    }
    notifications.sort(
      (a, b) =>
        new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime() ||
        b.id.localeCompare(a.id),
    );
    return notifications.slice(0, 100);
  }

  async markRead(recipient: string, dealer: string, id: string) {
    return withTenant(
      this.pool,
      dealer,
      async (client) =>
        (
          await client.query(
            `UPDATE public.crm_notifications SET read_at=COALESCE(read_at,now())
           WHERE tenant_id=$1::uuid AND id=$2::uuid AND recipient_user_id=$3::uuid
           RETURNING id::text AS id,read_at AS "readAt"`,
            [dealer, id, recipient],
          )
        ).rows[0],
    );
  }
}
