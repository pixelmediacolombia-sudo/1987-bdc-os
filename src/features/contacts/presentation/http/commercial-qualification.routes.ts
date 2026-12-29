import express from "express";
import type { Pool } from "pg";
import { CommercialQualificationController } from "./controllers/commercial-qualification.controller";

export function createCommercialQualificationRouter(pool: Pool): express.Router {
  const router = express.Router();
  const controller = new CommercialQualificationController(pool);
  router.get(
    "/conversations/:conversationId/commercial-qualification",
    controller.get.bind(controller),
  );
  router.patch(
    "/conversations/:conversationId/commercial-qualification",
    express.json({ limit: "8kb" }),
    controller.update.bind(controller),
  );
  return router;
}
