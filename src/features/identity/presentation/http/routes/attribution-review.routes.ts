import express from "express";
import type { Pool } from "pg";
import { AttributionReviewController } from "./controllers/attribution-review.controller";

export function createAttributionReviewRoutes(pool: Pool): express.Router {
  const router = express.Router();
  const controller = new AttributionReviewController(pool);
  router.get("/dealers/:dealerId/attribution/reviews", controller.list.bind(controller));
  router.post(
    "/dealers/:dealerId/attribution/reviews/:eventId",
    express.json({ limit: "8kb" }),
    controller.resolve.bind(controller),
  );
  return router;
}
