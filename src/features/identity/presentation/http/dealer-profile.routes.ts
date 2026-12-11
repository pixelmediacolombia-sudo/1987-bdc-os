import express from "express";
import type { Pool } from "pg";
import { DealerProfileController } from "./routes/controllers/dealer-profile.controller";

export function createDealerProfileRouter(pool: Pool, metaOauthConfigured = false): express.Router {
  const router = express.Router();
  const controller = new DealerProfileController(pool, metaOauthConfigured);
  router.get("/dealer/profile", controller.get.bind(controller));
  router.put("/dealer/profile", controller.update.bind(controller));
  return router;
}
