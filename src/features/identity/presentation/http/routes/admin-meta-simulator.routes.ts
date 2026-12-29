import express from "express";
import type { Pool } from "pg";
import { AdminMetaSimulatorController } from "./controllers/admin-meta-simulator.controller";
import type { IdentityRouteOptions } from "./route-helpers";

export function createAdminMetaSimulatorRoutes(
  pool: Pool,
  options: IdentityRouteOptions,
): express.Router {
  const router = express.Router();
  const controller = new AdminMetaSimulatorController(pool, Boolean(options.metaSimulatorEnabled));
  router.get("/admin/configuration/meta-simulator", controller.getSettings.bind(controller));
  router.put(
    "/admin/configuration/meta-simulator",
    express.json(),
    controller.saveSettings.bind(controller),
  );
  router.post(
    "/admin/configuration/meta-simulator/test",
    controller.runSimulation.bind(controller),
  );
  return router;
}
