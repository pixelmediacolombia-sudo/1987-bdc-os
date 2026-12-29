import express from "express";
import type { Pool } from "pg";
import type { IdentityRouteOptions } from "./route-helpers";
import { AdminOverviewController } from "./controllers/admin-overview.controller";
import { AdminControlsController } from "./controllers/admin-controls.controller";

export function createAdminOverviewRoutes(
  pool: Pool,
  options: IdentityRouteOptions,
): express.Router {
  const router = express.Router();
  const controller = new AdminOverviewController(pool, options);
  const controls = new AdminControlsController(pool, options);
  router.get("/admin/system/health", controller.getAdminSystemHealth.bind(controller));
  router.get("/admin/platform/controls", controls.get.bind(controls));
  router.post("/admin/platform/controls/preview", controls.preview.bind(controls));
  router.put("/admin/platform/controls/rules", controls.save.bind(controls));
  router.post("/admin/platform/controls/rollback", controls.rollback.bind(controls));
  router.get("/admin/users", controller.getAdminUsers.bind(controller));
  router.get("/admin/audit", controller.getAdminAudit.bind(controller));
  return router;
}
