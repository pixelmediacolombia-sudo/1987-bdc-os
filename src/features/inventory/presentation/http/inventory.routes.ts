import express from "express";
import type { Pool } from "pg";
import { InventoryController } from "./controllers/inventory.controller";
import { InventoryDemandController } from "./controllers/inventory-demand.controller";

export function createInventoryRouter(pool: Pool): express.Router {
  const router = express.Router();
  const controller = new InventoryController(pool);
  const demand = new InventoryDemandController(pool);
  router.get("/inventory/available", controller.available.bind(controller));
  router.get("/inventory/demand", demand.list.bind(demand));
  router.post("/inventory/demand", demand.record.bind(demand));
  router.post("/inventory/demand/:demandId/task", demand.createTask.bind(demand));
  router.post("/inventory/revalidate", controller.revalidate.bind(controller));
  router.post("/inventory/import", controller.importFile.bind(controller));
  router.post(
    "/inventory/sources/:sourceId/interrupt",
    controller.interruptSource.bind(controller),
  );
  return router;
}
