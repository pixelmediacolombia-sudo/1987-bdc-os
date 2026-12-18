import express from "express";
import type { Pool } from "pg";
import { ConversationAgentsController, type DraftGenerator } from "./controllers/conversation-agents.controller";
import type { PolicyPackProviderPort } from "@/modules/memory/application/ports/policy-pack.provider.port";
import { managerOnly } from "@/features/identity/presentation/http/routes/manager-only";
export type { ConversationAgentDraftInput } from "./controllers/conversation-agents.controller";

export function createConversationAgentsRouter(pool: Pool, enabled: boolean, allowedModels: string[], draftGenerator?: DraftGenerator, policyPackProvider?: PolicyPackProviderPort): express.Router {
  const router = express.Router();
  router.use("/conversation-agents", managerOnly(pool));
  const controller = new ConversationAgentsController(pool, enabled, allowedModels, draftGenerator, policyPackProvider);
  router.get("/conversation-agents/models", controller.getModels.bind(controller));
  router.get("/conversation-agents", controller.listAgents.bind(controller));
  router.post("/conversation-agents", controller.createAgent.bind(controller));
  router.put("/conversation-agents/:agentId", controller.updateAgent.bind(controller));
  router.post("/conversation-agents/:agentId/draft", controller.generateDraft.bind(controller));
  return router;
}
