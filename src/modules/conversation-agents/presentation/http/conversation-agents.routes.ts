import express from "express";
import type { Pool } from "pg";
import { ConversationAgentsController, type DraftGenerator } from "./controllers/conversation-agents.controller";
export type { ConversationAgentDraftInput } from "./controllers/conversation-agents.controller";

export function createConversationAgentsRouter(pool: Pool, enabled: boolean, allowedModels: string[], draftGenerator?: DraftGenerator): express.Router {
  const router = express.Router();
  const controller = new ConversationAgentsController(pool, enabled, allowedModels, draftGenerator);
  router.get("/conversation-agents/models", controller.getModels.bind(controller));
  router.get("/conversation-agents", controller.listAgents.bind(controller));
  router.post("/conversation-agents", controller.createAgent.bind(controller));
  router.put("/conversation-agents/:agentId", controller.updateAgent.bind(controller));
  router.post("/conversation-agents/:agentId/draft", controller.generateDraft.bind(controller));
  return router;
}
