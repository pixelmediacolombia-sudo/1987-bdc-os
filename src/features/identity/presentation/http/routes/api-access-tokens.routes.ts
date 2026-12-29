import express from "express";
import type { Pool } from "pg";
import { ApiAccessTokensController } from "./controllers/api-access-tokens.controller";
import { managerOnly } from "./manager-only";

export { DELEGABLE_API_SCOPES } from "./controllers/api-access-tokens.controller";

export function createApiAccessTokenManagementRouter(pool: Pool): express.Router {
  const router = express.Router();
  router.use("/api-tokens", managerOnly(pool));
  const controller = new ApiAccessTokensController(pool);
  router.get("/api-tokens", controller.listApiTokens.bind(controller));
  router.post("/api-tokens", controller.createApiToken.bind(controller));
  router.post("/api-tokens/:id/rotate", controller.rotateApiToken.bind(controller));
  router.delete("/api-tokens/:id", controller.deleteApiToken.bind(controller));
  return router;
}

export function createScopedReadApiRouter(pool: Pool): express.Router {
  const router = express.Router();
  const controller = new ApiAccessTokensController(pool);
  router.get("/contacts", controller.getContacts.bind(controller));
  router.post("/contacts", controller.createContact.bind(controller));
  router.patch("/contacts/:contactId", controller.updateContact.bind(controller));
  router.get("/conversations", controller.getConversations.bind(controller));
  router.get("/opportunities", controller.getOpportunities.bind(controller));
  router.get("/tasks", controller.getTasks.bind(controller));
  router.get("/appointments", controller.getAppointments.bind(controller));
  router.get("/reports/contacts", controller.getContactReports.bind(controller));
  router.get("/notifications", controller.getNotifications.bind(controller));
  router.get("/automation/workflows", controller.getAutomationWorkflows.bind(controller));
  router.get("/conversation-agents", controller.getConversationAgents.bind(controller));
  router.get("/dealer/profile", controller.getDealerProfile.bind(controller));
  router.get("/meta/connection", controller.getMetaConnection.bind(controller));
  router.get("/meta/capi", controller.getMetaCapi.bind(controller));
  router.get(
    "/automation/inbound-webhook-settings",
    controller.getInboundWebhookSettings.bind(controller),
  );
  return router;
}
