import { Router } from "express";
import type { Pool } from "pg";
import { WorkflowMigrationController } from "./workflow-migration.controller";

export function createWorkflowMigrationRouter(pool: Pool) {
  const router = Router(),
    c = new WorkflowMigrationController(pool);
  router.use("/dealer/workflow-migrations", c.access);
  router.get("/dealer/workflow-migrations", c.list);
  router.post("/dealer/workflow-migrations/inventory", c.capture);
  router.post("/dealer/workflow-migrations/qa-demo", c.demo);
  router.get("/dealer/workflow-migrations/:id", c.details);
  router.post("/dealer/workflow-migrations/:id/rebuild", c.rebuild);
  router.post("/dealer/workflow-migrations/:id/validate", c.validate);
  router.post("/dealer/workflow-migrations/:id/activate", c.activate);
  router.post("/dealer/workflow-migrations/:id/pause", c.pause);
  router.post("/dealer/workflow-migrations/:id/rollback", c.rollback);
  return router;
}
