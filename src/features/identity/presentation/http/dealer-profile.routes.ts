import express from "express";
import type { Pool } from "pg";
import { DealerProfileController } from "./routes/controllers/dealer-profile.controller";
import { managerOnly } from "./routes/manager-only";

export function createDealerProfileRouter(pool: Pool, metaOauthConfigured = false): express.Router {
  const router = express.Router();
  router.use("/dealer/profile", managerOnly(pool));
  const controller = new DealerProfileController(pool, metaOauthConfigured);
  router.get("/dealer/preferences", controller.getPreferences.bind(controller));
  router.get("/dealer/profile", controller.get.bind(controller));
  router.put("/dealer/profile", controller.update.bind(controller));
  return router;
}
