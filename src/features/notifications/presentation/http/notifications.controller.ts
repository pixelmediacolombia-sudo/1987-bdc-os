import type { Request, Response } from "express";
import type { Pool } from "pg";
import { activeSession } from "@/features/identity/presentation/http/routes/route-helpers";
import { isTenantMember } from "@/features/identity/application/tenant-membership.service";
import { NotificationsRepository } from "../../infrastructure/persistence/postgres/notifications.repository";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class NotificationsController {
  private readonly repository: NotificationsRepository;

  constructor(private readonly pool: Pool) {
    this.repository = new NotificationsRepository(pool);
  }

  async list(request: Request, response: Response): Promise<void> {
    try {
      const user = await activeSession(this.pool, request);
      if (!user) {
        response.status(401).json({ error: "Inicia sesión para continuar." });
        return;
      }
      response.set("Cache-Control", "no-store");
      response.json({
        notifications: await this.repository.list(user.id, user.account_type === "admin"),
      });
    } catch {
      if (!response.headersSent)
        response.status(500).json({ error: "No pudimos cargar tus notificaciones." });
    }
  }

  async markRead(request: Request, response: Response): Promise<void> {
    try {
      const user = await activeSession(this.pool, request);
      if (!user) {
        response.status(401).json({ error: "Inicia sesión para continuar." });
        return;
      }
      const dealer = typeof request.query.dealerId === "string" ? request.query.dealerId : "";
      const id =
        typeof request.params.notificationId === "string" ? request.params.notificationId : "";
      if (
        !UUID.test(dealer) ||
        !UUID.test(id) ||
        (user.account_type !== "admin" && !(await isTenantMember(this.pool, user.id, dealer)))
      ) {
        response.status(403).json({ error: "No tienes acceso a esta notificación." });
        return;
      }
      const saved = await this.repository.markRead(user.id, dealer, id);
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
