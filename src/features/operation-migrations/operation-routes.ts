import { Router } from "express";
import type { Pool } from "pg";
import { OperationController } from "./operation-controller";

export function createOperationMigrationRouter(pool: Pool) {
  const router = Router(),
    c = new OperationController(pool);
  router.use("/dealer/operation-migrations", c.access);
  router.get("/dealer/operation-migrations", c.list);
  router.get("/dealer/operation-migrations/qa-demo", c.demo);
  router.get("/dealer/operation-migrations/:id", c.details);
  router.post("/dealer/operation-migrations/preview", c.preview);
  router.post("/dealer/operation-migrations/import", c.execute);
  router.post("/dealer/operation-migrations/:id/rollback", c.rollback);
  return router;
}
