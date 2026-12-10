import express from "express";
import type { Pool } from "pg";
import { AdminDealerPolicyController } from "./controllers/admin-dealer-policy.controller";

export function createAdminDealerPolicyRoutes(pool: Pool): express.Router {
  const router = express.Router();
  const controller = new AdminDealerPolicyController(pool);
  router.get("/admin/dealers/:dealerId/policy", controller.get.bind(controller));
  router.post("/admin/dealers/:dealerId/policy/preview", controller.preview.bind(controller));
  router.put("/admin/dealers/:dealerId/policy", controller.save.bind(controller));
  return router;
}
