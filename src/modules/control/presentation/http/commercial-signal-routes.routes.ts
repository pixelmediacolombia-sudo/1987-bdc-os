import express from "express";
import type { Pool } from "pg";
import { CommercialSignalRoutesController } from "./controllers/commercial-signal-routes.controller";

export function createCommercialSignalRoutesRouter(pool: Pool): express.Router {
  const router = express.Router();
  const controller = new CommercialSignalRoutesController(pool);
  router.get("/commercial-signal-routes", controller.list.bind(controller));
  router.post("/commercial-signal-routes/preview", controller.preview.bind(controller));
  router.put("/commercial-signal-routes", controller.stage.bind(controller));
  router.get("/commercial-signal-routes/reconciliation", controller.listReviews.bind(controller));
  router.post("/commercial-signal-routes/reconciliation", controller.review.bind(controller));
  router.get("/commercial-signal-routes/history", controller.history.bind(controller));
  router.post(
    "/commercial-signal-routes/history/:historyId/rollback",
    controller.rollback.bind(controller),
  );
  return router;
}
