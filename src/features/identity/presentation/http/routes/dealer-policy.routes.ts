import express from "express";
import type { Pool } from "pg";
import { AdminDealerPolicyController } from "./controllers/admin-dealer-policy.controller";

export function createDealerPolicyRoutes(pool: Pool): express.Router {
  const router = express.Router();
  const controller = new AdminDealerPolicyController(pool, undefined, true);
  router.get("/dealer/policies/:dealerId", controller.get.bind(controller));
  router.post(
    "/dealer/policies/:dealerId/preview",
    express.json(),
    controller.preview.bind(controller),
  );
  router.put("/dealer/policies/:dealerId", express.json(), controller.save.bind(controller));
  return router;
}
