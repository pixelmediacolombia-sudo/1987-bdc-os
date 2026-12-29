import express from "express";
import type { Pool } from "pg";
import type { IdentityRouteOptions } from "./route-helpers";
import { AdminDealerController } from "./controllers/admin-dealer.controller";

export function createAdminDealerRoutes(pool: Pool, options: IdentityRouteOptions): express.Router {
  const router = express.Router();
  const controller = new AdminDealerController(pool, options);
  router.get("/admin/dealers", controller.getAdminDealers.bind(controller));

  router.get(
    "/admin/dealers/:dealerId/meta/connect",
    controller.getAdminDealersByDealerIdMetaConnect.bind(controller),
  );

  router.get(
    "/admin/dealers/:dealerId/configuration",
    controller.getAdminDealersByDealerIdConfiguration.bind(controller),
  );
  router.put(
    "/admin/dealers/:dealerId/meta/state",
    express.json(),
    controller.setAdminDealersByDealerIdMetaState.bind(controller),
  );

  return router;
}
