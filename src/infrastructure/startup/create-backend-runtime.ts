import { resolve } from "node:path";
import type { Pool } from "pg";
import type { AppConfig } from "@/infrastructure/config/env.config";
import type { IoredisClient } from "@/modules/control/infrastructure/redis/ioredis-client";
import { createHttpApp } from "@/presentation/http/create-http-app";
import { createScopedReadApiRouter } from "@/features/identity/presentation/http/routes/api-access-tokens.routes";
import { Aes256GcmTokenCryptor } from "@/modules/security/infrastructure/aes256-gcm-token.cryptor";
import { HmacOAuthStateService } from "@/features/meta/infrastructure/hmac-oauth-state.service";
import { PostgresWebhookRepository } from "@/modules/webhooks/infrastructure/persistence/postgres/postgres-webhook.repository";
import { ProcessInboundWebhookUseCase } from "@/modules/webhooks/application/process-inbound-webhook.use-case";
import { RedisWebhookQueue } from "@/modules/webhooks/infrastructure/redis/redis-webhook-queue";
import { ContactMutex } from "@/modules/control/application/contact-mutex";
import { BurstBufferService } from "@/modules/control/application/burst-buffer.service";
import { HumanSuppressionService } from "@/modules/control/application/human-suppression.service";
import { RedisBurstFlushQueue } from "@/modules/control/infrastructure/redis/redis-burst-flush-queue";
import { ConversationHydrator } from "@/modules/memory/application/conversation-hydrator";
import { LocalPolicyPackProvider } from "@/modules/memory/infrastructure/policies/local-policy-pack.provider";
import { PostgresDealerPolicyOverridesRepository } from "@/modules/control/infrastructure/persistence/postgres/postgres-dealer-policy-overrides.repository";
import { PostgresHydrationRepository } from "@/modules/memory/infrastructure/persistence/postgres/postgres-hydration.repository";
import { PostgresOutboundMessageRegistry } from "@/modules/control/infrastructure/persistence/postgres/postgres-outbound-message-registry";
import { createQualificationFlow } from "@/modules/control/infrastructure/composition/qualification-flow.composer";
import { createInboundConversationOrchestrator } from "@/modules/control/infrastructure/composition/inbound-conversation-orchestrator.composer";
import { PostgresDecisionLogRepository } from "@/modules/decisions/infrastructure/persistence/postgres/postgres-decision-log.repository";
import { PostgresPolicyContextRepository } from "@/modules/decisions/infrastructure/persistence/postgres/postgres-policy-context.repository";
import { PolicyEngine } from "@/modules/decisions/application/policy-engine";
import { PolicyEvaluationService } from "@/modules/decisions/application/policy-evaluation.service";
import { QuestionLedgerService } from "@/modules/decisions/application/QuestionLedgerService";
import { PolicyDiagnosticController } from "@/modules/decisions/presentation/http/policy-diagnostic.controller";
import { RedisDiagnosticController } from "@/presentation/http/redis-diagnostic.controller";
import { PostgresQualificationSignalRepository } from "@/modules/control/infrastructure/persistence/postgres/postgres-qualification-signal.repository";
import { QualificationSignalWorker } from "@/modules/control/infrastructure/qualification-signal.worker";
import { MetaCapiProvider } from "@/modules/control/infrastructure/meta-capi.provider";
import { CommercialSignalWorker } from "@/modules/control/infrastructure/commercial-signal.worker";
import { PostgresCommercialSignalDeliveryRepository } from "@/modules/control/infrastructure/persistence/postgres/postgres-commercial-signal-delivery.repository";
import { PostgresSofiaStateRepository } from "@/modules/control/infrastructure/persistence/postgres/postgres-sofia-state.repository";
import { LocalMediaUnderstandingAdapter } from "@/modules/media/infrastructure/local-media-understanding.adapter";
import { OpenAICompatibleConversationalModel } from "@/modules/ai/infrastructure/openai-compatible-conversational-model.adapter";
import { ConversationAiService } from "@/modules/control/application/conversation-ai.service";
import { PostgresConversationAiShadowRepository } from "@/modules/control/infrastructure/persistence/postgres/postgres-conversation-ai-shadow.repository";
import { OutboundDeliveryReconciliationService } from "@/modules/control/application/outbound-delivery-reconciliation.service";
import { RegisteredOutboundMessageSender } from "@/modules/control/application/registered-outbound-message-sender";
import { OutboundDeliveryReconciliationController } from "@/presentation/http/outbound-delivery-reconciliation.controller";
import { PostgresInternalDiagnosticAudit } from "@/presentation/http/postgres-internal-diagnostic-audit";
import { createIdentityRouter } from "@/features/identity/presentation/http/identity.routes";
import { RedisLoginAttemptLimiter } from "@/features/identity/infrastructure/redis-login-attempt-limiter";
import { createSmtpDealerInvitationMailer } from "@/features/identity/infrastructure/email/smtp-dealer-invitation-mailer";
import { MetaWebhookController } from "@/features/meta/presentation/http/meta-webhook.controller";
import { PostgresMetaDeliveryRepository } from "@/features/meta/infrastructure/persistence/postgres/postgres-meta-delivery.repository";
import {
  ArchivedConversationAttachmentReader,
  ConversationMediaArchiveWorker,
} from "@/modules/media/application/conversation-media-archive.service";
import { ConversationMediaRepository } from "@/modules/media/infrastructure/persistence/conversation-media.repository";
import { MetaAttachmentReader } from "@/features/meta/infrastructure/meta-attachment.reader";
import { MetaGraphApiClient } from "@/features/meta/infrastructure/meta-graph-api.client";
import { MetaOutboundMessageProvider } from "@/features/meta/infrastructure/meta-outbound-message.provider";
import { PostgresMetaMessagingConnectionRepository } from "@/features/meta/infrastructure/persistence/postgres/postgres-meta-messaging-connection.repository";
import { MetaOAuthClient } from "@/features/meta/application/oauth/meta-oauth.client";
import { MetaOAuthController } from "@/features/meta/presentation/http/meta-oauth.controller";
import { AutomationEngineWorker } from "@/modules/automations/application/automation-engine.worker";
import { AutomationMessageDeliveryWorker } from "@/modules/automations/application/automation-message-delivery.worker";
import { LocalAutomationMessageOutboxProvider } from "@/modules/automations/infrastructure/local-automation-message-outbox.provider";
import { AutomationWebhookDeliveryWorker } from "@/modules/automations/application/automation-webhook-delivery.worker";
import { SofiaOutboundGuard } from "@/modules/conversation-agents/application/sofia-outbound-guard";
import { ConversationAgentOpenAiAdapter } from "@/modules/conversation-agents/infrastructure/conversation-agent-openai.adapter";
import { AppointmentReminderWorker } from "@/features/appointments/application/appointment-reminder.worker";

export async function createBackendRuntime(
  config: AppConfig,
  pool: Pool,
  redis: IoredisClient,
): Promise<{
  app: ReturnType<typeof createHttpApp>;
  shutdown: () => Promise<void>;
}> {
  const stateService = new HmacOAuthStateService(config.oauthStateSecret);
  const cryptor = new Aes256GcmTokenCryptor(config.encryptionSecret);
  const metaMessagingConnections = new PostgresMetaMessagingConnectionRepository(pool, cryptor);
  const metaOAuthClient =
    config.metaAppId && config.metaAppSecret && config.metaOAuthRedirectUri
      ? new MetaOAuthClient(
          config.metaAppId,
          config.metaAppSecret,
          config.metaOAuthRedirectUri,
          config.metaGraphApiBaseUrl,
          config.metaGraphApiVersion,
          config.metaOAuthAuthorizationBaseUrl,
        )
      : undefined;
  const metaOAuthController = new MetaOAuthController(
    pool,
    stateService,
    metaOAuthClient,
    metaMessagingConnections,
    config.metaOAuthRedirectUri,
    process.env.BDC_APP_URL,
    config.metaOAuthScopes,
  );
  const metaOutboundProvider = new MetaOutboundMessageProvider(
    metaMessagingConnections,
    new MetaGraphApiClient(config.metaGraphApiBaseUrl, config.metaGraphApiVersion),
  );
  const automaticProvider = new SofiaOutboundGuard(pool, metaOutboundProvider);
  const manualProvider = new SofiaOutboundGuard(pool, metaOutboundProvider, true);
  const mediaRepository = new ConversationMediaRepository(pool);
  const attachmentReader = new ArchivedConversationAttachmentReader(
    mediaRepository,
    new MetaAttachmentReader(
      metaMessagingConnections,
      config.mediaRemoteAllowedHosts,
      config.metaGraphApiBaseUrl,
      config.metaGraphApiVersion,
    ),
  );
  const mediaArchiveWorker = new ConversationMediaArchiveWorker(mediaRepository, attachmentReader);
  mediaArchiveWorker.start();
  const policyPackProvider = new LocalPolicyPackProvider(
    resolve(process.cwd(), "policies"),
    new PostgresDealerPolicyOverridesRepository(pool),
  );
  const hydrator = new ConversationHydrator(
    new PostgresHydrationRepository(pool),
    policyPackProvider,
  );
  const qualificationSignalRepository = new PostgresQualificationSignalRepository(
    pool,
    config.metaCapiDealers,
    config.metaCapiEventName,
  );
  const questionLedger = new QuestionLedgerService(
    pool,
    config.qualificationSignalEnabled ? qualificationSignalRepository : undefined,
  );
  const policyEvaluator = new PolicyEvaluationService(
    new PostgresPolicyContextRepository(pool, policyPackProvider),
    new PolicyEngine(),
    new PostgresDecisionLogRepository(pool),
    questionLedger,
  );
  const outboundRegistry = new PostgresOutboundMessageRegistry(pool);
  const outboundDeliveryReconciliation = new OutboundDeliveryReconciliationService(
    outboundRegistry,
    metaOutboundProvider,
  );
  const conversationalAi = config.conversationalAiEnabled
    ? new ConversationAiService(
        new OpenAICompatibleConversationalModel(
          config.conversationalModelBaseUrl,
          config.conversationalModelApiKey!,
          config.conversationalExtractionModel,
          config.conversationalDraftingModel,
          config.conversationalModelTimeoutMs,
        ),
        new PostgresConversationAiShadowRepository(pool),
      )
    : undefined;
  const sofiaRepository = config.sofiaEnabled ? new PostgresSofiaStateRepository(pool) : undefined;
  const qualificationFlow = config.qualificationFlowEnabled
    ? createQualificationFlow({
        pool,
        outboundProvider: automaticProvider,
        outboundRegistry,
        policyEvaluator,
      })
    : undefined;
  const inboundConversationOrchestrator = createInboundConversationOrchestrator({
    hydrator,
    qualificationFlowEnabled: config.qualificationFlowEnabled,
    qualificationFlow,
    sofiaEnabled: config.sofiaEnabled,
    sofiaRepository,
    qualificationLedger: questionLedger,
    qualificationSignalEnabled: config.qualificationSignalEnabled,
    conversationalAi,
    conversationalAiSendEnabled: config.conversationalAiSendEnabled,
  });
  const contactMutex = new ContactMutex(redis, config.contactMutexTtlMs);
  const burstBuffer = new BurstBufferService(redis, contactMutex, inboundConversationOrchestrator, {
    bufferSeconds: config.burstBufferSeconds,
    controlTtlSeconds: config.burstBufferControlTtlSeconds,
    durableQueue: new RedisBurstFlushQueue(redis),
  });
  await burstBuffer.recoverPendingTimers();
  await burstBuffer.start();
  const humanSuppression = new HumanSuppressionService(burstBuffer, contactMutex);
  const mediaUnderstanding = config.mediaUnderstandingEnabled
    ? new LocalMediaUnderstandingAdapter({
        whisperExecutable: config.whisperCliPath,
        whisperModelPath: config.whisperModelPath,
        ffmpegExecutable: config.ffmpegCliPath,
        tesseractExecutable: config.tesseractCliPath,
        allowedMediaHosts: config.mediaRemoteAllowedHosts,
      })
    : undefined;
  const processWebhook = new ProcessInboundWebhookUseCase(
    new PostgresWebhookRepository(pool, outboundRegistry),
    burstBuffer,
    humanSuppression,
    policyEvaluator,
    undefined,
    mediaUnderstanding,
    undefined,
  );
  const webhookQueue = new RedisWebhookQueue(redis);
  const metaWebhookController = new MetaWebhookController(
    processWebhook,
    webhookQueue,
    config.metaWebhookVerifyToken,
    new PostgresMetaDeliveryRepository(pool),
  );
  await webhookQueue.start(async (job) => {
    await metaWebhookController.process(job.rawBody, job.signature);
  });
  let qualificationSignalWorker: QualificationSignalWorker | undefined;
  if (config.qualificationSignalEnabled) {
    const runtimeDatabase = await pool.query<{ database_name: string; database_user: string }>(
      "SELECT current_database() AS database_name, current_user AS database_user",
    );
    const databaseIdentity = runtimeDatabase.rows[0];
    console.info(
      `[Ticket8.5] Qualification signal runtime database database=${databaseIdentity?.database_name ?? "unknown"} user=${databaseIdentity?.database_user ?? "unknown"}`,
    );
    console.info(
      `[Ticket8.5] Qualification signal worker enabled configured_dealers=${config.metaCapiDealers.length} poll_ms=${config.qualificationSignalPollMs}`,
    );
    qualificationSignalWorker = new QualificationSignalWorker(
      qualificationSignalRepository,
      new MetaCapiProvider(),
      cryptor,
      config.nodeEnv,
      config.qualificationSignalPollMs,
    );
    await qualificationSignalWorker.start();
  } else {
    console.info(
      "[Ticket8.5] Qualification signal worker disabled reason=QUALIFICATION_SIGNAL_ENABLED_false",
    );
  }
  const commercialSignalWorker = config.commercialSignalWorkerEnabled
    ? new CommercialSignalWorker(
        new PostgresCommercialSignalDeliveryRepository(pool),
        new MetaCapiProvider(config.metaGraphApiBaseUrl, config.metaGraphApiVersion),
        cryptor,
        config.nodeEnv,
        config.qualificationSignalPollMs,
      )
    : undefined;
  if (commercialSignalWorker) await commercialSignalWorker.start();
  const policyDiagnosticController = new PolicyDiagnosticController(policyEvaluator);
  const redisDiagnosticController = new RedisDiagnosticController(redis);
  const outboundDeliveryReconciliationController = new OutboundDeliveryReconciliationController(
    outboundRegistry,
    outboundDeliveryReconciliation,
  );
  // The internal operations dashboard reads HGS CRM-owned data.
  const { createDashboardRouter } = require(
    resolve(process.cwd(), "dashboard/compiled/router.cjs"),
  );
  const dashboardRouter = createDashboardRouter({
    pool,
    publicDirectory: resolve(process.cwd(), "dashboard/public"),
    outboundSender: new RegisteredOutboundMessageSender(outboundRegistry, manualProvider),
  });
  const automationMessageDeliveryEnabled =
    config.automationMessageDeliveryEnabled || config.automationLocalMessageOutboxEnabled;
  const automationMessageDeliveryProvider = config.automationLocalMessageOutboxEnabled
    ? new LocalAutomationMessageOutboxProvider()
    : metaOutboundProvider;
  const guardedAutomationProvider = new SofiaOutboundGuard(pool, automationMessageDeliveryProvider);
  const automationAiModel =
    config.automationAiClassificationEnabled || config.automationAiWorkflowBuilderEnabled
      ? new OpenAICompatibleConversationalModel(
          config.conversationalModelBaseUrl,
          config.conversationalModelApiKey!,
          config.conversationalExtractionModel,
          config.conversationalDraftingModel,
          config.conversationalModelTimeoutMs,
        )
      : undefined;
  const conversationAgentAdapter = config.conversationalModelApiKey
    ? new ConversationAgentOpenAiAdapter(
        config.conversationalModelBaseUrl,
        config.conversationalModelApiKey,
        config.conversationalModelTimeoutMs,
      )
    : undefined;
  const app = createHttpApp({
    apexFrontend: config.hgsApexFrontendOrigin
      ? { origin: config.hgsApexFrontendOrigin, production: config.nodeEnv === "production" }
      : undefined,
    policyDiagnosticController,
    redisDiagnosticController,
    outboundDeliveryReconciliationController,
    dashboardRouter,
    internalDiagnostics: config.internalDiagnosticsEnabled
      ? {
          credentials: config.internalDiagnosticCredentials,
          audit: new PostgresInternalDiagnosticAudit(pool),
          production: config.nodeEnv === "production",
          allowedRemoteIps: config.internalDiagnosticAllowedRemoteIps,
        }
      : undefined,
    identityRouter: createIdentityRouter(pool, {
      production: config.nodeEnv === "production",
      loginAttemptLimiter: new RedisLoginAttemptLimiter(redis),
      publicAppUrl: process.env.BDC_APP_URL,
      invitationMailer: createSmtpDealerInvitationMailer(),
      metaCapiDealers: config.metaCapiDealers,
      metaCapiEventName: config.metaCapiEventName,
      metaOAuthStart: metaOAuthClient
        ? (tenantId) => metaOAuthController.authorizationUrl(tenantId)
        : undefined,
      metaOAuthConfigured: Boolean(metaOAuthClient),
      metaSimulatorEnabled: config.metaLocalSimulatorEnabled,
      redisPing: () => redis.ping(),
      redisDeadLetterCount: () => redis.zcard("queue:webhook:dead-letter"),
      webhookPendingOldest: async () => {
        const oldest = await redis.zrangeWithScores("queue:webhook:pending", 0, 0);
        return oldest[0] ? oldest[0].score : null;
      },
      conversationAttachmentReader: attachmentReader,
      conversationReplySender: {
        send: (input) =>
          manualProvider.send({
            tenantId: input.tenantId,
            conversationId: input.conversationId,
            contactId: input.contactId,
            content: input.content,
            semanticHash: `human-reply:${input.clientMessageId}`,
            channel: input.channel,
            attachment: input.attachment,
          }),
      },
      automationAiClassificationEnabled: config.automationAiClassificationEnabled,
      automationAiWorkflowBuilderEnabled: config.automationAiWorkflowBuilderEnabled,
      automationWorkflowGenerator: automationAiModel
        ? {
            generate: (prompt, validationFeedback) =>
              automationAiModel.generateAutomationWorkflow(prompt, validationFeedback),
          }
        : undefined,
      automationMessageDeliveryEnabled,
      automationLocalMessageOutboxEnabled: config.automationLocalMessageOutboxEnabled,
      automationLocalWebhookDeliveryEnabled: config.automationLocalWebhookDeliveryEnabled,
      automationWebhookCryptor: cryptor,
      crmLocalInboundWebhookEnabled: config.crmLocalInboundWebhookEnabled,
      conversationAgentsEnabled: config.conversationAgentsEnabled,
      conversationAgentModels: config.conversationAgentModels,
      conversationAgentPolicyProvider: policyPackProvider,
      conversationAgentDraftGenerator:
        conversationAgentAdapter?.generate.bind(conversationAgentAdapter),
    }),
    apiRouter: createScopedReadApiRouter(pool),
    crmInboundWebhook: { pool, enabled: config.crmLocalInboundWebhookEnabled },
    metaWebhook: { controller: metaWebhookController, appSecret: config.metaAppSecret },
    metaOAuth: metaOAuthController,
  });
  const automationEngine = config.automationEngineEnabled
    ? new AutomationEngineWorker(
        pool,
        config.automationEnginePollMs,
        automationAiModel?.classifyIntent
          ? async (input) => (await automationAiModel.classifyIntent!(input)).value
          : undefined,
        automationMessageDeliveryEnabled,
        config.automationLocalWebhookDeliveryEnabled,
      )
    : undefined;
  const appointmentReminderWorker = config.appointmentReminderDispatchEnabled
    ? new AppointmentReminderWorker(pool, config.appointmentReminderPollMs)
    : undefined;
  const automationMessageDeliveryWorker =
    config.automationEngineEnabled && automationMessageDeliveryEnabled
      ? new AutomationMessageDeliveryWorker(
          pool,
          guardedAutomationProvider,
          config.automationEnginePollMs,
        )
      : undefined;
  const automationWebhookDeliveryWorker =
    config.automationEngineEnabled && config.automationLocalWebhookDeliveryEnabled
      ? new AutomationWebhookDeliveryWorker(
          pool,
          config.automationLocalWebhookReceiverUrl!,
          config.automationLocalWebhookSecret!,
          cryptor,
          config.automationEnginePollMs,
        )
      : undefined;
  if (automationEngine) {
    await automationEngine.start();
    console.info(`[Automations] durable engine enabled poll_ms=${config.automationEnginePollMs}`);
  } else {
    console.info("[Automations] durable engine disabled reason=AUTOMATION_ENGINE_ENABLED_false");
  }
  if (automationMessageDeliveryWorker) {
    await automationMessageDeliveryWorker.start();
    console.info(
      `[Automations] ${config.automationLocalMessageOutboxEnabled ? "local outbox" : "Meta delivery"} worker enabled poll_ms=${config.automationEnginePollMs}`,
    );
  } else {
    console.info(
      "[Automations] Meta delivery worker disabled reason=AUTOMATION_MESSAGE_DELIVERY_ENABLED_false_or_engine_disabled",
    );
  }
  if (automationWebhookDeliveryWorker) {
    await automationWebhookDeliveryWorker.start();
    console.info(
      `[Automations] local webhook receiver enabled poll_ms=${config.automationEnginePollMs}`,
    );
  }
  if (appointmentReminderWorker) {
    await appointmentReminderWorker.start();
    console.info(
      "[Appointments] local in-app reminder worker enabled poll_ms=" +
        config.appointmentReminderPollMs,
    );
  } else {
    console.info(
      "[Appointments] reminder worker disabled reason=APPOINTMENT_REMINDER_DISPATCH_ENABLED_false",
    );
  }
  return {
    app,
    shutdown: async () => {
      await mediaArchiveWorker.stop();
      await Promise.all([
        webhookQueue.stop(),
        burstBuffer.stop(),
        qualificationSignalWorker?.stop(),
        commercialSignalWorker?.stop(),
        automationEngine?.stop(),
        automationMessageDeliveryWorker?.stop(),
        automationWebhookDeliveryWorker?.stop(),
        appointmentReminderWorker?.stop(),
        pool.end(),
        redis.close(),
      ]);
    },
  };
}
