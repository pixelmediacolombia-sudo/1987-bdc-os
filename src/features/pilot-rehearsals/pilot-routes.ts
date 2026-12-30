import { Router } from "express";
import type { Pool } from "pg";
import { PilotController } from "./pilot-controller";

export function createPilotRehearsalRouter(pool: Pool) {
  const router = Router();
  const controller = new PilotController(pool);
  router.use("/dealer/pilot-rehearsals", controller.access);
  router.get("/dealer/pilot-rehearsals", controller.list);
  router.get("/dealer/pilot-rehearsals/:id", controller.details);
  router.post("/dealer/pilot-rehearsals/prepare", controller.prepare);
  router.post("/dealer/pilot-rehearsals/:id/verify", controller.verify);
  router.post("/dealer/pilot-rehearsals/:id/return", controller.restore);
  return router;
}
