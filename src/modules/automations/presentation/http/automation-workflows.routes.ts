import express from "express";
import type { Pool } from "pg";
import { AutomationWorkflowsController } from "./controllers/automation-workflows.controller";
import type { SecretCryptor } from "@/modules/security/application/secret-cryptor.port";
import type { AutomationWorkflowGenerationPort } from "@/modules/automations/application/automation-workflow-generation.port";
import { managerOnly } from "@/features/identity/presentation/http/routes/manager-only";

export function createAutomationWorkflowsRouter(
  pool: Pool,
  aiClassificationEnabled = false,
  messageDeliveryEnabled = false,
  localOutboxEnabled = false,
  webhookCryptor?: SecretCryptor,
  aiWorkflowBuilderEnabled = false,
  workflowGenerator?: AutomationWorkflowGenerationPort,
): express.Router {
  const router = express.Router();
  router.use("/automation", managerOnly(pool));
  const controller = new AutomationWorkflowsController(
    pool,
    aiClassificationEnabled,
    messageDeliveryEnabled,
    localOutboxEnabled,
    webhookCryptor,
    aiWorkflowBuilderEnabled,
    workflowGenerator,
  );
  router.get(
    "/automation/workflow-folders",
    controller.getAutomationWorkflowFolders.bind(controller),
  );
  router.post(
    "/automation/workflow-folders",
    controller.createAutomationWorkflowFolder.bind(controller),
  );
  router.get("/automation/workflows", controller.getAutomationWorkflows.bind(controller));

  router.post("/automation/workflows", controller.createAutomationWorkflows.bind(controller));
  router.post(
    "/automation/workflows/generate",
    controller.generateAutomationWorkflow.bind(controller),
  );

  router.get(
    "/automation/workflows/:workflowId",
    controller.getAutomationWorkflowsByWorkflowId.bind(controller),
  );

  router.put(
    "/automation/workflows/:workflowId/draft",
    controller.replaceAutomationWorkflowsByWorkflowIdDraft.bind(controller),
  );
  router.put(
    "/automation/workflows/:workflowId/folder",
    controller.moveAutomationWorkflowToFolder.bind(controller),
  );

  router.post(
    "/automation/workflows/:workflowId/publish",
    controller.publishAutomationWorkflowsByWorkflowId.bind(controller),
  );

  router.get(
    "/automation/webhook-deliveries",
    controller.getAutomationWebhookDeliveries.bind(controller),
  );
  router.get(
    "/automation/webhook-settings",
    controller.getAutomationWebhookSettings.bind(controller),
  );
  router.put(
    "/automation/webhook-settings",
    controller.saveAutomationWebhookSettings.bind(controller),
  );
  router.get(
    "/automation/workflows/:workflowId/runs",
    controller.getAutomationWorkflowsByWorkflowIdRuns.bind(controller),
  );
  router.post(
    "/automation/workflows/:workflowId/test-runs",
    controller.createAutomationWorkflowLocalTestRun.bind(controller),
  );

  router.post(
    "/automation/runs/:runId/cancel",
    controller.createAutomationRunsByRunIdCancel.bind(controller),
  );

  router.post(
    "/automation/runs/:runId/retry",
    controller.createAutomationRunsByRunIdRetry.bind(controller),
  );

  router.post(
    "/automation/runs/:runId/replay",
    controller.createAutomationRunsByRunIdReplay.bind(controller),
  );
  router.post(
    "/automation/deliveries/:deliveryId/retry",
    controller.retryAutomationDelivery.bind(controller),
  );
  router.post(
    "/automation/deliveries/:deliveryId/resolve",
    controller.resolveAutomationDelivery.bind(controller),
  );
  return router;
}
