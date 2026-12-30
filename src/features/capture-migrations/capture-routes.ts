import { Router } from "express";
import type { Pool } from "pg";
import { CaptureController } from "./capture-controller";

export function createCaptureMigrationRouter(pool: Pool) {
  const router = Router();
  const controller = new CaptureController(pool);
  router.use("/dealer/capture-migrations", controller.access);
  router.get("/dealer/capture-migrations", controller.list);
  router.get("/dealer/capture-migrations/qa-demo", controller.demo);
  router.get("/dealer/capture-migrations/:id", controller.details);
  router.post("/dealer/capture-migrations/preview", controller.preview);
  router.post("/dealer/capture-migrations/register", controller.register);
  router.post("/dealer/capture-migrations/:id/rehearse", controller.rehearse);
  router.post("/dealer/capture-migrations/:id/prepare", controller.prepare);
  router.post("/dealer/capture-migrations/:id/return", controller.restore);
  return router;
}
