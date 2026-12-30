import { createWorkflowMigrationRouter } from "@/modules/automations/migration/workflow-migration.routes";
import { createPilotRehearsalRouter } from "@/features/pilot-rehearsals/pilot-routes";
import { createCaptureMigrationRouter } from "@/features/capture-migrations/capture-routes";
import { createOperationMigrationRouter } from "@/features/operation-migrations/operation-routes";
import { createGhlBackupRouter } from "@/features/ghl-backups/backup.routes";
import express from "express";
import type { Pool } from "pg";
import { createSessionRoutes } from "./routes/session.routes";
import { createAdminOverviewRoutes } from "./routes/admin-overview.routes";
import { createAdminDealerRoutes } from "./routes/admin-dealer.routes";
import { createAdminDealerMutationRoutes } from "./routes/admin-dealer-mutations.routes";
import { createAdminDealerPolicyRoutes } from "./routes/admin-dealer-policy.routes";
import { createDealerPolicyRoutes } from "./routes/dealer-policy.routes";
import { createInvitationRoutes } from "./routes/invitation.routes";
import { createContactsRouter } from "@/features/contacts/presentation/http/contacts.routes";
import { createOpportunitiesRouter } from "@/features/opportunities/presentation/http/opportunities.routes";
import { createAppointmentsRouter } from "@/features/appointments/presentation/http/appointments.routes";
import { createTasksRouter } from "@/features/tasks/presentation/http/tasks.routes";
import { createNotificationsRouter } from "@/features/notifications/presentation/http/notifications.routes";
import { createAutomationWorkflowsRouter } from "@/modules/automations/presentation/http/automation-workflows.routes";
import { createCrmInboundWebhookSettingsRouter } from "@/modules/webhooks/presentation/http/crm-inbound-webhook.routes";
import { createConversationAgentsRouter } from "@/modules/conversation-agents/presentation/http/conversation-agents.routes";
import { createContactReportsRouter } from "@/features/reports/presentation/http/contact-reports.routes";
import { createDealerProfileRouter } from "./dealer-profile.routes";
import { createAdminMetaSimulatorRoutes } from "./routes/admin-meta-simulator.routes";
import { createApiAccessTokenManagementRouter } from "./routes/api-access-tokens.routes";
import { createAttributionReviewRoutes } from "./routes/attribution-review.routes";
import { createCommercialSignalRoutesRouter } from "@/modules/control/presentation/http/commercial-signal-routes.routes";
import { createInventoryRouter } from "@/features/inventory/presentation/http/inventory.routes";
import type { IdentityRouteOptions } from "./routes/route-helpers";

export function createIdentityRouter(pool: Pool, options: IdentityRouteOptions): express.Router {
  const router = express.Router();
  router.use(createSessionRoutes(pool, options));
  router.use(createApiAccessTokenManagementRouter(pool));
  router.use(createAttributionReviewRoutes(pool));
  router.use(createCommercialSignalRoutesRouter(pool));
  router.use(createAdminOverviewRoutes(pool, options));
  router.use(createAdminMetaSimulatorRoutes(pool, options));
  router.use(createAdminDealerRoutes(pool, options));
  router.use(createAdminDealerMutationRoutes(pool, options));
  router.use(createAdminDealerPolicyRoutes(pool));
  router.use(createDealerPolicyRoutes(pool));
  router.use(createDealerProfileRouter(pool, options.metaOAuthConfigured ?? false));
  router.use(createInvitationRoutes(pool, options));
  router.use(
    createContactsRouter(
      pool,
      options.conversationReplySender,
      options.conversationAttachmentReader,
    ),
  );
  router.use(createContactReportsRouter(pool));
  router.use(createOpportunitiesRouter(pool));
  router.use(createInventoryRouter(pool));
  router.use(createGhlBackupRouter(pool));
  router.use(createOperationMigrationRouter(pool));
  router.use(createCaptureMigrationRouter(pool));
  router.use(createPilotRehearsalRouter(pool));
  router.use(createWorkflowMigrationRouter(pool));
  router.use(createAppointmentsRouter(pool));
  router.use(createTasksRouter(pool));
  router.use(createNotificationsRouter(pool));
  router.use(
    createCrmInboundWebhookSettingsRouter(pool, options.crmLocalInboundWebhookEnabled ?? false),
  );
  router.use(
    createConversationAgentsRouter(
      pool,
      options.conversationAgentsEnabled ?? false,
      options.conversationAgentModels ?? [],
      options.conversationAgentDraftGenerator,
      options.conversationAgentPolicyProvider,
    ),
  );
  router.use(
    createAutomationWorkflowsRouter(
      pool,
      options.automationAiClassificationEnabled ?? false,
      options.automationMessageDeliveryEnabled ?? false,
      options.automationLocalWebhookDeliveryEnabled ?? false,
      options.automationWebhookCryptor,
      options.automationAiWorkflowBuilderEnabled ?? false,
      options.automationWorkflowGenerator,
    ),
  );
  return router;
}
