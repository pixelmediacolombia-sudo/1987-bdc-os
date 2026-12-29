import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import express from "express";
import { Pool } from "pg";
import test from "node:test";
import {
  createApiAccessTokenManagementRouter,
  createScopedReadApiRouter,
  DELEGABLE_API_SCOPES,
} from "./api-access-tokens.routes";
import { ensureIdentityTables } from "@/features/identity/infrastructure/persistence/postgres/identity.migration";
import { ensureTenantRowLevelSecurity } from "@/features/identity/infrastructure/persistence/postgres/tenant-rls.migration";
import { ensureAdminAuditTable } from "@/features/identity/infrastructure/persistence/postgres/admin-audit.migration";
import { ensureWebhookTables } from "@/modules/webhooks/infrastructure/persistence/postgres/webhooks.migration";
import { ensureConversationWorkflowColumns } from "@/features/contacts/infrastructure/persistence/postgres/conversation-workflow.migration";
import { ensureOpportunitiesTable } from "@/features/opportunities/infrastructure/persistence/postgres/opportunities.migration";
import { ensureAppointmentsTables } from "@/features/appointments/infrastructure/persistence/postgres/appointments.migration";
import { ensureTasksTable } from "@/features/tasks/infrastructure/persistence/postgres/tasks.migration";
import { ensureNotificationsTable } from "@/features/notifications/infrastructure/persistence/postgres/notifications.migration";
import { ensureAutomationWorkflows } from "@/modules/automations/infrastructure/persistence/postgres/automation-workflows.migration";
import { ensureConversationAgents } from "@/modules/conversation-agents/infrastructure/persistence/postgres/conversation-agents.migration";
import { ensureCrmInboundWebhookTables } from "@/modules/webhooks/infrastructure/persistence/postgres/crm-inbound-webhooks.migration";
import { ensureQualificationSignalTables } from "@/modules/webhooks/infrastructure/persistence/postgres/qualification-signals.migration";
import { ensureMetaMessagingTables } from "@/features/meta/infrastructure/persistence/postgres/meta-messaging.migration";
import { ensureRuntimeRolePrivileges } from "@/infrastructure/database/runtime-role.migration";

const enabled = process.env.API_ACCESS_E2E === "1" && Boolean(process.env.DATABASE_URL);
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const json = (response: Response) => response.json() as Promise<Record<string, any>>;

test(
  "local API tokens enforce every available scope and dealer isolation",
  { skip: !enabled },
  async () => {
    const ssl = ["1", "true", "yes"].includes((process.env.PGSSL ?? "").toLowerCase())
      ? { rejectUnauthorized: false }
      : undefined;
    const migrationPool = new Pool({
      connectionString: process.env.DATABASE_MIGRATION_URL ?? process.env.DATABASE_URL,
      ssl,
    });
    await ensureWebhookTables(migrationPool);
    await ensureIdentityTables(migrationPool);
    await ensureConversationWorkflowColumns(migrationPool);
    await ensureAdminAuditTable(migrationPool);
    await ensureOpportunitiesTable(migrationPool);
    await ensureAppointmentsTables(migrationPool);
    await ensureTasksTable(migrationPool);
    await ensureNotificationsTable(migrationPool);
    await ensureAutomationWorkflows(migrationPool);
    await ensureConversationAgents(migrationPool);
    await ensureCrmInboundWebhookTables(migrationPool);
    await ensureQualificationSignalTables(migrationPool);
    await ensureMetaMessagingTables(migrationPool);
    await ensureTenantRowLevelSecurity(migrationPool);
    await ensureRuntimeRolePrivileges(migrationPool);

    const sslOpt = ssl ? { ssl } : {};
    const fixturePool = new Pool({
      connectionString: process.env.DATABASE_MIGRATION_URL ?? process.env.DATABASE_URL,
      ...sslOpt,
    });
    const apiPool = new Pool({
      connectionString: process.env.RUNTIME_DATABASE_URL ?? process.env.DATABASE_URL,
      ...sslOpt,
      ...(process.env.RUNTIME_DATABASE_URL ? {} : { options: "-c role=bdc" }),
    });
    const tenantIds = [randomUUID(), randomUUID()];
    const userId = randomUUID();
    const email = `api-scope-${randomUUID()}@example.test`;
    const sessionToken = randomBytes(32).toString("base64url");
    const contactIds = tenantIds.map(() => randomUUID());
    const conversationIds = tenantIds.map(() => randomUUID());
    const auditPrefix = `api-scope-${randomUUID()}`;
    const app = express();
    app.use(express.json({ limit: "16kb" }));
    app.use("/auth", createApiAccessTokenManagementRouter(apiPool));
    app.use("/api/v1", createScopedReadApiRouter(apiPool));
    let server: ReturnType<typeof app.listen> | undefined;
    let userCreated = false;

    try {
      const fixture = await fixturePool.connect();
      try {
        await fixture.query("BEGIN");
        await fixture.query("SET LOCAL ROLE bdc");
        await fixture.query(
          "INSERT INTO public.app_users (id,email,display_name,account_type,status) VALUES ($1,$2,'API scope synthetic user','user','active')",
          [userId, email],
        );
        userCreated = true;
        for (const [index, tenantId] of tenantIds.entries()) {
          await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantId]);
          await fixture.query(
            `INSERT INTO public.tenants (dealer_id,dealer_name,timezone,policy_version,status,sofia_enabled,qualification_flow_enabled,qualification_signal_enabled)
           VALUES ($1,$2,'America/Bogota','api-scope-e2e','active',false,false,false)`,
            [tenantId, `API Scope Dealer ${index + 1}`],
          );
          await fixture.query(
            "INSERT INTO public.dealer_profile_settings (tenant_id) VALUES ($1)",
            [tenantId],
          );
          await fixture.query(
            `INSERT INTO public.contacts (id,tenant_id,provider_contact_id,display_name,phone,preferred_language,consent_state)
           VALUES ($1,$2,$3,$4,$5,'es','unknown')`,
            [
              contactIds[index],
              tenantId,
              `api-scope:${contactIds[index]}`,
              `API Scope Contact ${index + 1}`,
              `+1 555 71${index}00`,
            ],
          );
          await fixture.query(
            `INSERT INTO public.conversations (id,tenant_id,contact_id,provider_conversation_id,channel,state,last_activity)
           VALUES ($1,$2,$3,$4,'messenger','open',now())`,
            [
              conversationIds[index],
              tenantId,
              contactIds[index],
              `api-scope:${conversationIds[index]}`,
            ],
          );
          await fixture.query(
            "INSERT INTO public.opportunities (tenant_id,contact_id,title,contact_name,amount_cents,currency_code,stage) VALUES ($1,$2,$3,$4,12345,'USD','new')",
            [tenantId, contactIds[index], `Opportunity ${index + 1}`, `Contact ${index + 1}`],
          );
          await fixture.query(
            "INSERT INTO public.crm_tasks (tenant_id,contact_id,source_entity_type,source_entity_id,title) VALUES ($1,$2,'contact',$2,$3)",
            [tenantId, contactIds[index], `Task ${index + 1}`],
          );
          await fixture.query(
            "INSERT INTO public.appointments (tenant_id,contact_id,title,starts_at,ends_at) VALUES ($1,$2,$3,now()+interval '1 day',now()+interval '1 day 1 hour')",
            [tenantId, contactIds[index], `Appointment ${index + 1}`],
          );
          await fixture.query(
            "INSERT INTO public.crm_notifications (tenant_id,recipient_user_id,title,body,automation_reference_id) VALUES ($1,$2,$3,'Synthetic notification',$4)",
            [tenantId, userId, `Notification ${index + 1}`, `${auditPrefix}:${index}`],
          );
          await fixture.query(
            "INSERT INTO public.automation_workflows (tenant_id,name,draft_definition,created_by_user_id,updated_by_user_id) VALUES ($1,$2,'{}'::jsonb,$3,$3)",
            [tenantId, `Workflow ${index + 1}`, userId],
          );
          await fixture.query(
            "INSERT INTO public.conversation_agents (tenant_id,name,instructions,model,created_by_user_id,updated_by_user_id) VALUES ($1,$2,'Synthetic instructions','gpt-test',$3,$3)",
            [tenantId, `Agent ${index + 1}`, userId],
          );
          await fixture.query(
            "INSERT INTO public.dealer_meta_connection_modes (tenant_id,state) VALUES ($1,'simulated')",
            [tenantId],
          );
          await fixture.query(
            "INSERT INTO public.crm_inbound_webhook_settings (tenant_id,enabled,token_hash) VALUES ($1,false,$2)",
            [tenantId, sha(`webhook-secret-${index}`)],
          );
          await fixture.query(
            "INSERT INTO public.user_tenant_memberships (user_id,tenant_id,role) VALUES ($1,$2,'manager')",
            [userId, tenantId],
          );
        }
        await fixture.query(
          "INSERT INTO public.app_sessions (user_id,token_hash,expires_at) VALUES ($1,$2,now()+interval '10 minutes')",
          [userId, sha(sessionToken)],
        );
        await fixture.query("COMMIT");
      } catch (error) {
        await fixture.query("ROLLBACK");
        throw error;
      } finally {
        fixture.release();
      }

      server = app.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const base = `http://127.0.0.1:${address.port}`;
      const create = await fetch(`${base}/auth/api-tokens`, {
        method: "POST",
        headers: { cookie: `bdc_os_session=${sessionToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          name: "Read only scope matrix",
          dealerId: tenantIds[0],
          scopes: [...DELEGABLE_API_SCOPES],
          expiresInDays: 30,
        }),
      });
      assert.equal(create.status, 201, await create.clone().text());
      const created = (await json(create)) as any;
      const secret = created.secret as string;
      assert.ok(secret.startsWith("hgs_"));
      assert.equal(
        (
          await fixturePool.query(
            "SELECT token_hash FROM public.dealer_api_access_tokens WHERE token_hash=$1",
            [sha(secret)],
          )
        ).rowCount,
        1,
      );
      assert.equal(
        (
          await fixturePool.query(
            "SELECT 1 FROM public.dealer_api_access_tokens WHERE token_hash=$1",
            [secret],
          )
        ).rowCount,
        0,
        "plaintext token is never stored",
      );

      const authorization = { authorization: `Bearer ${secret}` };
      const scopedPaths = [
        "/api/v1/contacts",
        "/api/v1/conversations",
        "/api/v1/opportunities",
        "/api/v1/tasks",
        "/api/v1/appointments?from=2026-12-10T00%3A00%3A00.000Z&to=2026-12-20T00%3A00%3A00.000Z",
        "/api/v1/reports/contacts",
        "/api/v1/notifications",
        "/api/v1/automation/workflows",
        "/api/v1/conversation-agents",
        "/api/v1/dealer/profile",
        "/api/v1/meta/connection",
        "/api/v1/meta/capi",
        "/api/v1/automation/inbound-webhook-settings",
      ];
      for (const path of scopedPaths) {
        const result = await fetch(`${base}${path}`, { headers: authorization });
        assert.equal(result.status, 200, `${path}: ${await result.clone().text()}`);
      }
      const crossDealer = await fetch(`${base}/api/v1/contacts?dealerId=${tenantIds[1]}`, {
        headers: authorization,
      });
      assert.equal(crossDealer.status, 200);
      const contacts = (await json(crossDealer)) as { contacts: Array<{ displayName: string }> };
      assert.deepEqual(
        contacts.contacts.map((item) => item.displayName),
        ["API Scope Contact 1"],
        "query parameters cannot switch the token's dealer",
      );
      assert.equal(
        (
          await fetch(`${base}/api/v1/conversations`, {
            headers: {
              authorization: `Bearer ${secret}`,
              cookie: `bdc_os_session=${sessionToken}`,
            },
          })
        ).status,
        200,
      );
      const noBearer = await fetch(`${base}/api/v1/contacts`, {
        headers: { cookie: `bdc_os_session=${sessionToken}` },
      });
      assert.equal(noBearer.status, 401, "web sessions are not API bearer credentials");
      const noBearerReference = noBearer.headers.get("x-correlation-id");

      const noScopes = await fetch(`${base}/auth/api-tokens`, {
        method: "POST",
        headers: { cookie: `bdc_os_session=${sessionToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          name: "No scopes",
          dealerId: tenantIds[0],
          scopes: [],
          expiresInDays: 30,
        }),
      });
      assert.equal(noScopes.status, 400);
      const wrongScope = await fetch(`${base}/auth/api-tokens`, {
        method: "POST",
        headers: { cookie: `bdc_os_session=${sessionToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          name: "Wrong dealer",
          dealerId: tenantIds[1],
          scopes: ["contacts:read"],
          expiresInDays: 30,
        }),
      });
      assert.equal(
        wrongScope.status,
        201,
        "the shared synthetic advisor is a member of both test dealers",
      );
      const secondSecret = ((await json(wrongScope)) as any).secret as string;
      assert.equal(
        (await fetch(`${base}/api/v1/contacts`, { headers: { authorization: `Bearer ${secret}` } }))
          .status,
        200,
      );
      const noScope = await fetch(`${base}/api/v1/conversations`, {
        headers: { authorization: `Bearer ${secondSecret}`, "x-correlation-id": secondSecret },
      });
      assert.equal(noScope.status, 403, "a token without conversations:read is denied");
      const noScopeReference = noScope.headers.get("x-correlation-id");
      assert.notEqual(
        noScopeReference,
        secondSecret,
        "client-supplied token text cannot become an audit reference",
      );

      const createdContactResponse = await fetch(`${base}/api/v1/contacts`, {
        method: "POST",
        headers: { ...authorization, "content-type": "application/json" },
        body: JSON.stringify({
          displayName: "Synthetic API created",
          phone: "+1 555 712999",
          email: "api-created@example.test",
          preferredLanguage: "en",
        }),
      });
      assert.equal(createdContactResponse.status, 201, await createdContactResponse.clone().text());
      const createdContact = (await json(createdContactResponse)).contact as {
        id: string;
        dealerId: string;
        consentState: string;
        displayName: string;
      };
      assert.equal(createdContact.dealerId, tenantIds[0], "the token fixes the dealer scope");
      assert.equal(
        createdContact.consentState,
        "unknown",
        "API creation cannot grant contact consent",
      );
      assert.equal(createdContact.displayName, "Synthetic API created");
      const duplicateContact = await fetch(`${base}/api/v1/contacts`, {
        method: "POST",
        headers: { ...authorization, "content-type": "application/json" },
        body: JSON.stringify({ displayName: "Duplicate API contact", phone: "+1 555 712999" }),
      });
      assert.equal(duplicateContact.status, 409, "duplicate phone/email values are rejected");
      const updatedContactResponse = await fetch(`${base}/api/v1/contacts/${createdContact.id}`, {
        method: "PATCH",
        headers: { ...authorization, "content-type": "application/json" },
        body: JSON.stringify({ displayName: "Synthetic API updated", preferredLanguage: "es" }),
      });
      assert.equal(updatedContactResponse.status, 200, await updatedContactResponse.clone().text());
      assert.equal(
        ((await json(updatedContactResponse)).contact as { displayName: string }).displayName,
        "Synthetic API updated",
      );
      const forbiddenConsent = await fetch(`${base}/api/v1/contacts/${createdContact.id}`, {
        method: "PATCH",
        headers: { ...authorization, "content-type": "application/json" },
        body: JSON.stringify({ consentState: "granted" }),
      });
      assert.equal(forbiddenConsent.status, 400, "consent fields are outside contacts:write");
      const otherTenantContact = await fetch(`${base}/api/v1/contacts/${contactIds[1]}`, {
        method: "PATCH",
        headers: { ...authorization, "content-type": "application/json" },
        body: JSON.stringify({ displayName: "Must not cross dealer" }),
      });
      assert.equal(
        otherTenantContact.status,
        404,
        "the token cannot update another dealer's contact",
      );
      assert.equal(
        (
          await fetch(`${base}/api/v1/contacts/${createdContact.id}`, {
            method: "DELETE",
            headers: authorization,
          })
        ).status,
        404,
        "contacts:write does not expose deletion",
      );
      const stillPresent = await fixturePool.query(
        "SELECT consent_state,display_name FROM public.contacts WHERE id=$1::uuid AND tenant_id=$2::uuid",
        [createdContact.id, tenantIds[0]],
      );
      assert.equal(stillPresent.rows[0]?.consent_state, "unknown");
      assert.equal(stillPresent.rows[0]?.display_name, "Synthetic API updated");
      const writeAudit = await fixturePool.query<{ summary: string }>(
        "SELECT summary FROM public.admin_audit_events WHERE actor_user_id=$1::uuid AND target_tenant_id=$2::uuid AND entity_id=$3 AND action IN ('contact.created','contact.updated') ORDER BY action",
        [userId, tenantIds[0], createdContact.id],
      );
      assert.equal(writeAudit.rowCount, 2, "create and update produce audit records");
      const auditText = writeAudit.rows.map((row) => row.summary).join(" ");
      assert.equal(
        auditText.includes("api-created@example.test"),
        false,
        "audit does not store contact email",
      );
      assert.equal(
        auditText.includes("+1 555 712999"),
        false,
        "audit does not store contact phone",
      );
      assert.equal(
        auditText.includes("Synthetic API updated"),
        false,
        "audit does not store contact name",
      );
      assert.equal(
        (
          await fetch(`${base}/api/v1/contacts`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${secondSecret}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ displayName: "Denied", phone: "+1 555 710999" }),
          })
        ).status,
        403,
        "contacts:read does not imply contacts:write",
      );

      const rotationCreate = await fetch(`${base}/auth/api-tokens`, {
        method: "POST",
        headers: { cookie: `bdc_os_session=${sessionToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          name: "Synthetic rotation",
          dealerId: tenantIds[0],
          scopes: ["contacts:read", "contacts:write"],
          expiresInDays: 90,
        }),
      });
      assert.equal(rotationCreate.status, 201);
      const originalRotationToken = (await json(rotationCreate)) as any;
      const rotationResponse = await fetch(
        `${base}/auth/api-tokens/${originalRotationToken.token.id}/rotate?dealerId=${tenantIds[0]}`,
        { method: "POST", headers: { cookie: `bdc_os_session=${sessionToken}` } },
      );
      assert.equal(rotationResponse.status, 201, await rotationResponse.clone().text());
      const rotated = (await json(rotationResponse)) as any;
      assert.notEqual(rotated.token.id, originalRotationToken.token.id);
      assert.equal(rotated.token.name, originalRotationToken.token.name);
      assert.deepEqual(rotated.token.scopes, originalRotationToken.token.scopes);
      assert.equal(
        new Date(rotated.token.expiresAt).getTime(),
        new Date(originalRotationToken.token.expiresAt).getTime(),
        "rotation keeps the original expiration",
      );
      assert.ok(rotated.secret.startsWith("hgs_"));
      assert.equal(
        (
          await fixturePool.query(
            "SELECT 1 FROM public.dealer_api_access_tokens WHERE token_hash=$1",
            [sha(originalRotationToken.secret)],
          )
        ).rowCount,
        0,
        "rotation removes the old credential",
      );
      assert.equal(
        (
          await fixturePool.query(
            "SELECT 1 FROM public.dealer_api_access_tokens WHERE token_hash=$1",
            [sha(rotated.secret)],
          )
        ).rowCount,
        1,
        "only the new hash is stored",
      );
      assert.equal(
        (
          await fetch(`${base}/api/v1/contacts`, {
            headers: { authorization: `Bearer ${originalRotationToken.secret}` },
          })
        ).status,
        401,
        "the old token stops working immediately",
      );
      assert.equal(
        (
          await fetch(`${base}/api/v1/contacts`, {
            headers: { authorization: `Bearer ${rotated.secret}` },
          })
        ).status,
        200,
        "the replacement preserves its read scope",
      );
      assert.equal(
        (
          await fetch(`${base}/api/v1/contacts`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${rotated.secret}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ displayName: "Rotated API contact", phone: "+1 555 713999" }),
          })
        ).status,
        201,
        "the replacement preserves its write scope",
      );
      const wrongDealerRotation = await fetch(
        `${base}/auth/api-tokens/${rotated.token.id}/rotate?dealerId=${tenantIds[1]}`,
        { method: "POST", headers: { cookie: `bdc_os_session=${sessionToken}` } },
      );
      assert.equal(
        wrongDealerRotation.status,
        404,
        "a token cannot be rotated under another dealer",
      );
      const rotationAudit = await fixturePool.query(
        "SELECT 1 FROM public.admin_audit_events WHERE actor_user_id=$1::uuid AND target_tenant_id=$2::uuid AND action='dealer.api_token_rotated' AND entity_id=$3",
        [userId, tenantIds[0], rotated.token.id],
      );
      assert.equal(
        rotationAudit.rowCount,
        1,
        "rotation is audited against the replacement without recording a secret",
      );

      const limitedTokenResponse = await fetch(`${base}/auth/api-tokens`, {
        method: "POST",
        headers: { cookie: `bdc_os_session=${sessionToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          name: "Synthetic quota test",
          dealerId: tenantIds[0],
          scopes: ["contacts:read"],
          expiresInDays: 30,
        }),
      });
      assert.equal(limitedTokenResponse.status, 201);
      const limitedSecret = ((await json(limitedTokenResponse)) as any).secret as string;
      // The quota uses PostgreSQL calendar-minute windows. Start with enough time
      // for all requests so crossing a minute does not reset the counter mid-test.
      const windowClock = await fixturePool.query<{ second: number }>(
        "SELECT EXTRACT(SECOND FROM clock_timestamp())::float AS second",
      );
      const second = Number(windowClock.rows[0]?.second ?? 0);
      if (second >= 40)
        await new Promise((resolve) => setTimeout(resolve, Math.ceil((60 - second) * 1000) + 250));
      for (let requestNumber = 1; requestNumber <= 120; requestNumber += 1) {
        const response = await fetch(`${base}/api/v1/contacts`, {
          headers: { authorization: `Bearer ${limitedSecret}` },
        });
        assert.equal(response.status, 200, `request ${requestNumber} remains within the quota`);
      }
      const overQuota = await fetch(`${base}/api/v1/contacts`, {
        headers: { authorization: `Bearer ${limitedSecret}` },
      });
      assert.equal(
        overQuota.status,
        429,
        "the next request is blocked until the next minute window",
      );
      const overQuotaReference = overQuota.headers.get("x-correlation-id");

      const revoked = await fetch(
        `${base}/auth/api-tokens/${created.token.id}?dealerId=${tenantIds[0]}`,
        { method: "DELETE", headers: { cookie: `bdc_os_session=${sessionToken}` } },
      );
      assert.equal(revoked.status, 204);
      const deletedToken = await fixturePool.query(
        "SELECT 1 FROM public.dealer_api_access_tokens WHERE id=$1::uuid",
        [created.token.id],
      );
      assert.equal(deletedToken.rowCount, 0, "revocation permanently deletes the token record");
      const revokeAudit = await fixturePool.query(
        "SELECT 1 FROM public.admin_audit_events WHERE actor_user_id=$1::uuid AND action='dealer.api_token_revoked' AND entity_id=$2",
        [userId, created.token.id],
      );
      assert.equal(revokeAudit.rowCount, 1, "permanent deletion keeps its immutable audit event");
      const revokedUse = await fetch(`${base}/api/v1/contacts`, { headers: authorization });
      assert.equal(revokedUse.status, 401, "revocation takes effect immediately");
      const revokedReference = revokedUse.headers.get("x-correlation-id");
      const rejectionReferences = [
        noBearerReference,
        noScopeReference,
        overQuotaReference,
        revokedReference,
      ];
      assert.equal(
        rejectionReferences.every(
          (reference) => typeof reference === "string" && /^[0-9a-f-]{36}$/.test(reference),
        ),
        true,
      );
      const rejectedAudit = await fixturePool.query<{
        reference_id: string;
        actor_user_id: string | null;
        target_tenant_id: string | null;
        entity_id: string | null;
        outcome: string;
        summary: string;
      }>(
        `SELECT reference_id, actor_user_id::text, target_tenant_id::text, entity_id, outcome, summary
       FROM public.admin_audit_events WHERE reference_id = ANY($1::text[])`,
        [rejectionReferences],
      );
      assert.equal(rejectedAudit.rowCount, 4, "all selected bearer denials are recorded once");
      const rejectedByReference = new Map(rejectedAudit.rows.map((row) => [row.reference_id, row]));
      assert.equal(rejectedByReference.get(noBearerReference!)?.actor_user_id, null);
      assert.equal(rejectedByReference.get(noScopeReference!)?.actor_user_id, userId);
      assert.equal(rejectedByReference.get(noScopeReference!)?.target_tenant_id, tenantIds[1]);
      assert.equal(rejectedByReference.get(overQuotaReference!)?.summary.includes("cuota"), true);
      assert.equal(rejectedByReference.get(revokedReference!)?.actor_user_id, null);
      assert.equal(
        rejectedAudit.rows.every((row) => row.outcome === "failure"),
        true,
      );
      const rejectionText = JSON.stringify(rejectedAudit.rows);
      for (const value of [
        secret,
        secondSecret,
        limitedSecret,
        sessionToken,
        sha(secret),
        sha(secondSecret),
      ]) {
        assert.equal(
          rejectionText.includes(value),
          false,
          "rejected-request audit never stores credentials or hashes",
        );
      }
      const expired = await fixturePool.query(
        "UPDATE public.dealer_api_access_tokens SET expires_at=now()-interval '1 second' WHERE token_hash=$1",
        [sha(secondSecret)],
      );
      assert.equal(expired.rowCount, 1);
      assert.equal(
        (
          await fetch(`${base}/api/v1/contacts`, {
            headers: { authorization: `Bearer ${secondSecret}` },
          })
        ).status,
        401,
        "expired tokens are rejected",
      );
      await fixturePool.query("UPDATE public.app_users SET status='disabled' WHERE id=$1", [
        userId,
      ]);
      assert.equal(
        (
          await fetch(`${base}/api/v1/contacts`, {
            headers: { authorization: `Bearer ${secondSecret}` },
          })
        ).status,
        401,
        "disabled accounts are rejected",
      );
    } finally {
      await new Promise<void>((resolve) => server?.close(() => resolve()) ?? resolve());
      try {
        const cleanup = await fixturePool.connect();
        try {
          for (const tenantId of tenantIds) {
            await cleanup.query("BEGIN");
            await cleanup.query("SET LOCAL ROLE bdc");
            await cleanup.query("SELECT set_config('app.tenant_id',$1,true)", [tenantId]);
            await cleanup.query("DELETE FROM public.tenants WHERE dealer_id=$1::uuid", [tenantId]);
            await cleanup.query("COMMIT");
          }
          if (userCreated)
            await cleanup.query("DELETE FROM public.app_users WHERE id=$1::uuid", [userId]);
        } catch (error) {
          await cleanup.query("ROLLBACK").catch(() => undefined);
          throw error;
        } finally {
          cleanup.release();
        }
      } finally {
        await apiPool.end();
        await fixturePool.end();
        await migrationPool.end();
      }
    }
  },
);
