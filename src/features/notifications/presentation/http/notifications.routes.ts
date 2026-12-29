import express from "express";
import type { Pool } from "pg";
import {
  activeSession,
  type IdentityUser,
} from "@/features/identity/presentation/http/routes/route-helpers";
import { isTenantMember } from "@/features/identity/application/tenant-membership.service";
import {
  withTenant,
  withUser,
} from "@/features/identity/infrastructure/persistence/postgres/tenant-transaction";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
type Notification = {
  id: string;
  dealerId: string;
  dealerName: string;
  title: string;
  body: string;
  createdAt: Date | string;
  readAt: Date | string | null;
};

async function dealerUser(
  pool: Pool,
  request: express.Request,
  response: express.Response,
): Promise<IdentityUser | undefined> {
  const user = await activeSession(pool, request);
  if (!user) {
    response.status(401).json({ error: "Inicia sesión para continuar." });
    return;
  }
  if (user.account_type !== "user") {
    response.status(403).json({ error: "Esta sección requiere una cuenta de dealer." });
    return;
  }
  return user;
}

export class NotificationsController {
  constructor(private readonly pool: Pool) {}

  async list(request: express.Request, response: express.Response): Promise<void> {
    try {
      const user = await dealerUser(this.pool, request, response);
      if (!user) return;
      const dealerIds = await withUser(this.pool, user.id, async (client) =>
        (
          await client.query<{ tenant_id: string }>(
            "SELECT tenant_id::text AS tenant_id FROM public.user_tenant_memberships WHERE user_id=$1 ORDER BY tenant_id",
            [user.id],
          )
        ).rows.map((row) => row.tenant_id),
      );
      const notifications: Notification[] = [];
      for (const dealerId of dealerIds) {
        const scoped = await withTenant(
          this.pool,
          dealerId,
          async (client) =>
            (
              await client.query<Notification>(
                `SELECT n.id::text AS id,n.tenant_id::text AS "dealerId",t.dealer_name AS "dealerName",
                  n.title,n.body,n.created_at AS "createdAt",n.read_at AS "readAt"
             FROM public.crm_notifications n JOIN public.tenants t ON t.dealer_id=n.tenant_id
            WHERE n.tenant_id=$1::uuid AND n.recipient_user_id=$2::uuid
            ORDER BY n.created_at DESC,n.id DESC LIMIT 50`,
                [dealerId, user.id],
              )
            ).rows,
        );
        notifications.push(...scoped);
      }
      notifications.sort(
        (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
      );
      response.json({ notifications: notifications.slice(0, 100) });
    } catch {
      if (!response.headersSent)
        response.status(500).json({ error: "No pudimos cargar tus notificaciones." });
    }
  }

  async markRead(request: express.Request, response: express.Response): Promise<void> {
    try {
      const user = await dealerUser(this.pool, request, response);
      if (!user) return;
      const dealerId = typeof request.query.dealerId === "string" ? request.query.dealerId : "";
      const notificationId =
        typeof request.params.notificationId === "string" ? request.params.notificationId : "";
      if (
        !UUID.test(dealerId) ||
        !UUID.test(notificationId) ||
        !(await isTenantMember(this.pool, user.id, dealerId))
      ) {
        response.status(403).json({ error: "No tienes acceso a esta notificación." });
        return;
      }
      const saved = await withTenant(
        this.pool,
        dealerId,
        async (client) =>
          (
            await client.query(
              `UPDATE public.crm_notifications SET read_at=COALESCE(read_at,now())
          WHERE tenant_id=$1::uuid AND id=$2::uuid AND recipient_user_id=$3::uuid
          RETURNING id::text AS id,read_at AS "readAt"`,
              [dealerId, notificationId, user.id],
            )
          ).rows[0],
      );
      if (!saved) {
        response.status(404).json({ error: "No encontramos esa notificación." });
        return;
      }
      response.json({ notification: saved });
    } catch {
      if (!response.headersSent)
        response.status(500).json({ error: "No pudimos actualizar la notificación." });
    }
  }
}

export function createNotificationsRouter(pool: Pool): express.Router {
  const router = express.Router();
  const controller = new NotificationsController(pool);
  router.get("/notifications", controller.list.bind(controller));
  router.patch("/notifications/:notificationId/read", controller.markRead.bind(controller));
  return router;
}
