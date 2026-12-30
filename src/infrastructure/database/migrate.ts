import { ensurePilotRehearsals } from "@/features/pilot-rehearsals/pilot-migration";
import { ensureCaptureMigrations } from "@/features/capture-migrations/capture-migration";
import { ensureCommercialSignalReconciliation } from "@/modules/control/infrastructure/persistence/postgres/commercial-signal-reconciliation.migration";
import { ensureGhlBackupTables } from "@/features/ghl-backups/backup.migration";
import { loadAppConfig } from "@/infrastructure/config/env.config";
import { createPostgresPool } from "@/infrastructure/database/postgres-pool";
import { ensureWebhookTables } from "@/modules/webhooks/infrastructure/persistence/postgres/webhooks.migration";
import { ensureMemoryTables } from "@/modules/memory/infrastructure/persistence/postgres/memory.migration";
import { ensureDecisionLogsTable } from "@/modules/decisions/infrastructure/persistence/postgres/decision-logs.migration";
import { ensureQualificationSignalTables } from "@/modules/webhooks/infrastructure/persistence/postgres/qualification-signals.migration";
import { ensureTenantFeatureFlags } from "@/modules/control/infrastructure/persistence/postgres/tenant-flags.migration";
import { ensureSharedDealerPolicy } from "@/modules/control/infrastructure/persistence/postgres/shared-dealer-policy.migration";
import { ensureConversationAiShadowTables } from "@/modules/control/infrastructure/persistence/postgres/conversation-ai-shadow.migration";
import { ensureInternalDiagnosticAuditTable } from "@/presentation/http/internal-diagnostic-audit.migration";
import { ensureIdentityTables } from "@/features/identity/infrastructure/persistence/postgres/identity.migration";
import { ensureConversationWorkflowColumns } from "@/features/contacts/infrastructure/persistence/postgres/conversation-workflow.migration";
import { ensureConversationMessageDelivery } from "@/features/contacts/infrastructure/persistence/postgres/conversation-messages.migration";
import { ensureConversationResponseCycles } from "@/features/contacts/infrastructure/persistence/postgres/conversation-response-cycles.migration";
import { ensureAdminAuditTable } from "@/features/identity/infrastructure/persistence/postgres/admin-audit.migration";
import { ensureAdminControls } from "@/features/identity/infrastructure/persistence/postgres/admin-controls.migration";
import { ensureTenantRowLevelSecurity } from "@/features/identity/infrastructure/persistence/postgres/tenant-rls.migration";
import { ensureOpportunitiesTable } from "@/features/opportunities/infrastructure/persistence/postgres/opportunities.migration";
import { ensureAppointmentsTables } from "@/features/appointments/infrastructure/persistence/postgres/appointments.migration";
import { ensureTasksTable } from "@/features/tasks/infrastructure/persistence/postgres/tasks.migration";
import { ensureAutomationEventOutbox } from "@/modules/automations/infrastructure/persistence/postgres/automation-event-outbox.migration";
import { ensureAutomationWorkflows } from "@/modules/automations/infrastructure/persistence/postgres/automation-workflows.migration";
import { ensureAutomationEngine } from "@/modules/automations/infrastructure/persistence/postgres/automation-engine.migration";
import { ensureAutomationWebhookDeliveries } from "@/modules/automations/infrastructure/persistence/postgres/automation-webhook-deliveries.migration";
import { ensureCrmInboundWebhookTables } from "@/modules/webhooks/infrastructure/persistence/postgres/crm-inbound-webhooks.migration";
import { ensureSofiaAssistance } from "@/modules/conversation-agents/infrastructure/persistence/postgres/sofia-assistance.migration";
import { ensureConversationAgents } from "@/modules/conversation-agents/infrastructure/persistence/postgres/conversation-agents.migration";
import { ensureMarketingAttribution } from "@/modules/webhooks/infrastructure/persistence/postgres/marketing-attribution.migration";
import { ensureCommercialQualification } from "@/modules/control/infrastructure/persistence/postgres/commercial-qualification.migration";
import { ensureCommercialSignalLedger } from "@/modules/control/infrastructure/persistence/postgres/commercial-signal-ledger.migration";
import { ensureCommercialSignalRoutes } from "@/modules/control/infrastructure/persistence/postgres/commercial-signal-routes.migration";
import { ensureInventoryTables } from "@/features/inventory/infrastructure/persistence/postgres/inventory.migration";
import { ensureInventoryDemandTables } from "@/features/inventory/infrastructure/persistence/postgres/inventory-demand.migration";

async function main(): Promise<void> {
  const config = loadAppConfig();
  const pool = createPostgresPool(config.migrationDatabaseUrl ?? config.databaseUrl, config.pgSsl);
  try {
    await ensureWebhookTables(pool);
    await ensureIdentityTables(pool);
    await ensureConversationWorkflowColumns(pool);
    await ensureConversationMessageDelivery(pool);
    await ensureConversationResponseCycles(pool);
    await ensureAdminAuditTable(pool);
    await ensureAdminControls(pool);
    await ensureOpportunitiesTable(pool);
    await ensureAppointmentsTables(pool);
    await ensureTasksTable(pool);
    await ensureAutomationEventOutbox(pool);
    await ensureAutomationWorkflows(pool);
    await ensureAutomationEngine(pool);
    await ensureAutomationWebhookDeliveries(pool);
    await ensureCrmInboundWebhookTables(pool);
    await ensureConversationAgents(pool);
    await ensureSofiaAssistance(pool);
    await ensureTenantFeatureFlags(pool);
    await ensureMemoryTables(pool);
    await ensureDecisionLogsTable(pool);
    await ensureQualificationSignalTables(pool);
    await ensureMarketingAttribution(pool);
    await ensureCommercialQualification(pool);
    await ensureCommercialSignalLedger(pool);
    await ensureCommercialSignalRoutes(pool);
    await ensureCommercialSignalReconciliation(pool);
    await ensureInventoryTables(pool);
    await ensureInventoryDemandTables(pool);
    await ensureGhlBackupTables(pool);
    await ensureCaptureMigrations(pool);
    await ensurePilotRehearsals(pool);
    await ensureConversationAiShadowTables(pool);
    await ensureInternalDiagnosticAuditTable(pool);
    const sharedDealerActivated = await ensureSharedDealerPolicy(pool);
    await ensureTenantRowLevelSecurity(pool);
    console.log(
      `Database migration completed: webhooks, identity, tenant flags, facts, objectives, Sofia state, qualification signals, Meta messaging, and shared dealer policy baseline are ready (shared_dealer_activated=${sharedDealerActivated}).`,
    );
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  if (error instanceof Error) {
    const databaseError = error as Error & { code?: string };
    console.error("Database migration failed:", {
      code:
        typeof databaseError.code === "string" && /^[A-Z0-9]{1,10}$/.test(databaseError.code)
          ? databaseError.code
          : "unknown",
    });
  } else {
    console.error("Database migration failed: unknown error");
  }
  process.exitCode = 1;
});
