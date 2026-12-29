import type { RequestHandler } from "express";
import type { Pool } from "pg";
import { activeSession } from "@/features/identity/presentation/http/routes/route-helpers";
import { isTenantManager } from "@/features/identity/application/tenant-membership.service";
import { withTenant } from "@/features/identity/infrastructure/persistence/postgres/tenant-transaction";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function ghlBackupAccess(pool: Pool): RequestHandler {
  return async (request, response, next) => {
    try {
      response.set("Cache-Control", "no-store");
      const user = await activeSession(pool, request);
      if (!user) {
        response.status(401).json({ error: "Inicia sesión para continuar." });
        return;
      }

      const dealerId = typeof request.query.dealerId === "string" ? request.query.dealerId : "";
      if (!UUID.test(dealerId) || Object.keys(request.query).some((key) => key !== "dealerId")) {
        response.status(400).json({ error: "Indica un dealer válido." });
        return;
      }
      if (user.account_type !== "admin" && !(await isTenantManager(pool, user.id, dealerId))) {
        response.status(403).json({
          error:
            "Solo el gestor de este dealer o el administrador global puede acceder al respaldo.",
        });
        return;
      }

      const isAdmin = user.account_type === "admin";
      if (!isAdmin && (request.method !== "GET" || !["/", "/imports"].includes(request.path))) {
        response.status(403).json({
          error:
            "Solo el administrador global puede cargar, descargar o restaurar archivos de migración. El gestor tiene acceso de consulta.",
        });
        return;
      }
      const activeDealer = await withTenant(
        pool,
        dealerId,
        async (client) =>
          (
            await client.query(
              "SELECT 1 FROM public.tenants WHERE dealer_id=$1 AND status='active'",
              [dealerId],
            )
          ).rowCount === 1,
      );
      if (!activeDealer) {
        response.status(404).json({ error: "No encontramos el dealer activo." });
        return;
      }

      response.locals.dealerId = dealerId;
      response.locals.actorId = user.id;
      response.locals.canManage = isAdmin;
      next();
    } catch {
      response.status(500).json({ error: "No pudimos comprobar el acceso al respaldo." });
    }
  };
}
