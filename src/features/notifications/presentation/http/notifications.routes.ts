import express from "express";
import type { Pool } from "pg";
import { NotificationsController } from "./notifications.controller";

export function createNotificationsRouter(pool: Pool): express.Router {
  const router = express.Router();
  const controller = new NotificationsController(pool);
  router.get("/notifications", controller.list.bind(controller));
  router.patch("/notifications/:notificationId/read", controller.markRead.bind(controller));
  return router;
}
