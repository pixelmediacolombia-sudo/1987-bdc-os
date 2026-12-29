import type { RequestHandler } from "express";
import type { Pool } from "pg";
import { activeSession } from "./route-helpers";
import {
  dealerRoleForSession,
  isTenantManager,
} from "@/features/identity/application/tenant-membership.service";

export function managerOnly(pool: Pool): RequestHandler {
  return async (request, response, next) => {
    try {
      const user = await activeSession(pool, request);
      if (!user) {
        response.status(401).json({ error: "Inicia sesión para continuar." });
        return;
      }
      if (
        user.account_type !== "user" ||
        (await dealerRoleForSession(pool, user.id)) !== "manager"
      ) {
        response
          .status(403)
          .json({ error: "Solo el usuario gestor puede acceder a esta sección." });
        return;
      }
      const dealerId =
        typeof request.query.dealerId === "string"
          ? request.query.dealerId
          : typeof request.body?.dealerId === "string"
            ? request.body.dealerId
            : undefined;
      if (dealerId && !(await isTenantManager(pool, user.id, dealerId))) {
        response
          .status(403)
          .json({ error: "Solo el usuario gestor de este dealer puede acceder." });
        return;
      }
      next();
    } catch {
      response.status(500).json({ error: "No pudimos verificar el permiso del usuario." });
    }
  };
}
