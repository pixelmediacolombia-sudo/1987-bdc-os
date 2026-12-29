import express from "express";
import type { Pool } from "pg";
import { CommercialSignalController } from "./controllers/commercial-signal.controller";

export function createCommercialSignalRouter(pool: Pool): express.Router {
  const router = express.Router();
  const controller = new CommercialSignalController(pool);
  router.get("/conversations/:conversationId/commercial-signals", controller.list.bind(controller));
  router.post(
    "/conversations/:conversationId/commercial-signals/compare",
    express.json({ limit: "2kb" }),
    controller.compare.bind(controller),
  );
  return router;
}
