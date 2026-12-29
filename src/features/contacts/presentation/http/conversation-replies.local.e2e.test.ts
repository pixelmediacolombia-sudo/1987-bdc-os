import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import express from "express";
import { Pool } from "pg";
import test from "node:test";
import { createIdentityRouter } from "@/features/identity/presentation/http/identity.routes";
import { ensureTenantRowLevelSecurity } from "@/features/identity/infrastructure/persistence/postgres/tenant-rls.migration";
import { ensureAdminAuditTable } from "@/features/identity/infrastructure/persistence/postgres/admin-audit.migration";
import { ensureConversationWorkflowColumns } from "@/features/contacts/infrastructure/persistence/postgres/conversation-workflow.migration";
import { ensureConversationMessageDelivery } from "@/features/contacts/infrastructure/persistence/postgres/conversation-messages.migration";
import { ensureWebhookTables } from "@/modules/webhooks/infrastructure/persistence/postgres/webhooks.migration";
import { MetaGraphApiError } from "@/features/meta/infrastructure/meta-graph-api.client";
import { ensureAppointmentsTables } from "@/features/appointments/infrastructure/persistence/postgres/appointments.migration";
import { ensureInventoryTables } from "@/features/inventory/infrastructure/persistence/postgres/inventory.migration";
import { importInventoryFeed } from "@/features/inventory/application/import-inventory-feed";
import { listAvailableInventory } from "@/features/inventory/application/inventory-availability.service";

const localE2E = process.env.CRM_REPLIES_E2E === "1" && Boolean(process.env.DATABASE_URL);

test(
  "CRM replies persist by dealer, identify the sender, and prevent duplicate delivery",
  { skip: !localE2E },
  async () => {
    const ssl = ["1", "true", "yes"].includes((process.env.PGSSL ?? "").toLowerCase())
      ? { rejectUnauthorized: false }
      : undefined;
    const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl });
    const apiPool = new Pool({
      connectionString: process.env.RUNTIME_DATABASE_URL ?? process.env.DATABASE_URL,
      ssl,
      ...(process.env.RUNTIME_DATABASE_URL ? {} : { options: "-c role=bdc" }),
    });
    const migrationPool = new Pool({
      connectionString: process.env.DATABASE_MIGRATION_URL ?? process.env.DATABASE_URL,
      ssl,
    });
    try {
      await ensureWebhookTables(migrationPool);
      await ensureAdminAuditTable(migrationPool);
      await ensureConversationWorkflowColumns(migrationPool);
      await ensureConversationMessageDelivery(migrationPool);
      await ensureInventoryTables(migrationPool);
      await ensureAppointmentsTables(migrationPool);
      await ensureTenantRowLevelSecurity(migrationPool);
    } finally {
      await migrationPool.end();
    }

    const fixture = await pool.connect();
    const tenantIds = [randomUUID(), randomUUID()];
    const userIds = [randomUUID(), randomUUID()];
    const contactIds = [randomUUID(), randomUUID()];
    const conversationIds = [randomUUID(), randomUUID()];
    const tokens = [randomBytes(32).toString("base64url"), randomBytes(32).toString("base64url")];
    const tokenHashes = tokens.map((token) => createHash("sha256").update(token).digest("hex"));
    const auditIds = [randomUUID(), randomUUID(), randomUUID()];
    const providerCalls: Array<{
      tenantId: string;
      contactId: string;
      content: string;
      channel: string;
      clientMessageId: string;
    }> = [];
    const failedOnce = new Set<string>();
    let server: ReturnType<express.Application["listen"]> | undefined;
    const app = express();
    app.use(express.json());
    app.use(
      "/auth",
      createIdentityRouter(apiPool, {
        production: false,
        conversationReplySender: {
          async send(input) {
            providerCalls.push(input);
            if (input.content === "temporary rejection" && !failedOnce.has(input.clientMessageId)) {
              failedOnce.add(input.clientMessageId);
              throw new MetaGraphApiError("Synthetic provider rejection", 400);
            }
            if (input.content === "uncertain delivery")
              throw new MetaGraphApiError("Synthetic timeout after request");
            return { providerMessageId: `provider-${input.clientMessageId}` };
          },
        },
      }),
    );
    const request = (port: number, index: number, path: string, init: RequestInit = {}) =>
      fetch(`http://127.0.0.1:${port}${path}`, {
        ...init,
        headers: {
          cookie: `bdc_os_session=${tokens[index]}`,
          ...(init.body ? { "content-type": "application/json" } : {}),
          ...init.headers,
        },
      });
    try {
      await fixture.query(
        "INSERT INTO public.app_users (id, email, display_name, account_type, status) VALUES ($1, $2, $3, 'user', 'active'), ($4, $5, $6, 'user', 'active')",
        [
          userIds[0],
          `crm-reply-${randomUUID()}@example.test`,
          "Asesora CRM 1",
          userIds[1],
          `crm-reply-${randomUUID()}@example.test`,
          "Asesor CRM 2",
        ],
      );
      for (const [index, tenantId] of tenantIds.entries()) {
        await fixture.query("BEGIN");
        await fixture.query("SET LOCAL ROLE bdc");
        await fixture.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
        await fixture.query(
          `INSERT INTO public.tenants (dealer_id, dealer_name, timezone, policy_version, status, sofia_enabled, qualification_flow_enabled, qualification_signal_enabled)
         VALUES ($1, $2, 'America/Bogota', 'crm-replies-e2e', 'active', false, false, false)`,
          [tenantId, `CRM Reply Dealer ${index + 1}`],
        );
        await fixture.query(
          `INSERT INTO public.contacts (id, tenant_id, provider_contact_id, display_name, phone, preferred_language, consent_state)
         VALUES ($1, $2, $3, $4, $5, 'es', 'unknown')`,
          [
            contactIds[index],
            tenantId,
            `provider-contact-${contactIds[index]}`,
            `CRM Reply Contact ${index + 1}`,
            `+1 555 02${index}00`,
          ],
        );
        await fixture.query(
          "INSERT INTO public.conversations (id, tenant_id, contact_id, provider_conversation_id, channel, state, assigned_user_id) VALUES ($1, $2, $3, $4, 'messenger', 'open', $5)",
          [
            conversationIds[index],
            tenantId,
            contactIds[index],
            `provider-conversation-${conversationIds[index]}`,
            userIds[index],
          ],
        );
        await fixture.query(
          "INSERT INTO public.user_tenant_memberships (user_id, tenant_id, role) VALUES ($1, $2, $3)",
          [userIds[index], tenantId, index === 1 ? "manager" : "advisor"],
        );
        await fixture.query("COMMIT");
        await fixture.query(
          "INSERT INTO public.app_sessions (user_id, token_hash, expires_at) VALUES ($1, $2, now() + interval '10 minutes')",
          [userIds[index], tokenHashes[index]],
        );
      }

      server = app.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const port = address.port;
      const send = (
        dealerIndex: number,
        clientMessageId: string,
        content: string,
        conversationIndex = dealerIndex,
      ) =>
        request(
          port,
          dealerIndex,
          `/auth/conversations/${conversationIds[conversationIndex]}/messages?dealerId=${tenantIds[dealerIndex]}`,
          {
            method: "POST",
            headers: { "x-correlation-id": auditIds[0] },
            body: JSON.stringify({ clientMessageId, content }),
          },
        );

      const successKey = randomUUID();
      const success = await send(0, successKey, "Hola desde el equipo");
      assert.equal(success.status, 201);
      const successBody = (await success.json()) as {
        message: {
          status: string;
          senderUserId: string;
          senderName: string;
          content: string;
          externalId?: string;
        };
        replayed: boolean;
      };
      assert.equal(successBody.message.status, "sent");
      assert.equal(successBody.message.senderUserId, userIds[0]);
      assert.equal(successBody.message.senderName, "Asesora CRM 1");
      assert.equal(successBody.message.content, "Hola desde el equipo");
      assert.equal(successBody.replayed, false);
      assert.deepEqual(providerCalls[0], {
        tenantId: tenantIds[0],
        contactId: `provider-contact-${contactIds[0]}`,
        content: "Hola desde el equipo",
        channel: "FB",
        clientMessageId: successKey,
      });

      const duplicate = await send(0, successKey, "Hola desde el equipo");
      assert.equal(duplicate.status, 200);
      assert.equal(((await duplicate.json()) as { replayed: boolean }).replayed, true);
      assert.equal(providerCalls.length, 1, "a replay does not contact the provider twice");
      const conflict = await send(0, successKey, "Contenido distinto");
      assert.equal(conflict.status, 409, "a reused idempotency key cannot change message content");

      const crossDealer = await send(1, randomUUID(), "Cross dealer attempt", 0);
      assert.equal(crossDealer.status, 404, "a conversation from another dealer is hidden");
      assert.equal(providerCalls.length, 1, "a cross-tenant attempt is never sent");

      const retryKey = randomUUID();
      const rejected = await send(0, retryKey, "temporary rejection");
      assert.equal(rejected.status, 502);
      assert.equal(
        ((await rejected.json()) as { message: { status: string } }).message.status,
        "failed",
      );
      const retried = await send(0, retryKey, "temporary rejection");
      assert.equal(retried.status, 201);
      assert.equal(
        ((await retried.json()) as { message: { status: string } }).message.status,
        "sent",
      );

      const uncertainKey = randomUUID();
      const uncertain = await send(0, uncertainKey, "uncertain delivery");
      assert.equal(uncertain.status, 502);
      assert.equal(
        ((await uncertain.json()) as { message: { status: string } }).message.status,
        "uncertain",
      );
      const callCountAfterUncertainty = providerCalls.length;
      const blockedRetry = await send(0, uncertainKey, "uncertain delivery");
      assert.equal(blockedRetry.status, 409);
      assert.equal(
        providerCalls.length,
        callCountAfterUncertainty,
        "an uncertain delivery is never resent automatically",
      );

      const unit = {
        vin: "1HGCM82633A004352",
        branchCode: "QA",
        stockNumber: "QA-014",
        year: 2024,
        make: "Mazda",
        model: "CX-5",
        condition: "used",
        priceCents: 2090000,
        currency: "USD",
        mileage: 18000,
        status: "available",
        sourceUpdatedAt: "2026-12-22T15:00:00Z",
        photoUrls: [],
        photosApproved: false,
      };
      const inventoryFeed = (current: typeof unit) => ({
        dealerId: tenantIds[0],
        sourceId: "qa-file",
        snapshotComplete: true,
        units: [current],
      });
      await importInventoryFeed(apiPool, inventoryFeed(unit));
      const proof = (await listAvailableInventory(apiPool, tenantIds[0]!))[0]!.proof;
      const sendWithProof = (clientMessageId: string, inventoryProof: typeof proof) =>
        request(
          port,
          0,
          `/auth/conversations/${conversationIds[0]}/messages?dealerId=${tenantIds[0]}`,
          {
            method: "POST",
            body: JSON.stringify({
              clientMessageId,
              content: "La Mazda QA está disponible",
              inventoryProof,
            }),
          },
        );
      const appointmentId = randomUUID();
      await fixture.query(
        "INSERT INTO public.appointments (id,tenant_id,contact_id,assigned_user_id,title,starts_at,ends_at,status,created_by_user_id) VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5,now()+interval '1 day',now()+interval '1 day 1 hour','confirmed',$4::uuid)",
        [appointmentId, tenantIds[0], contactIds[0], userIds[0], "Visita del comprador QA"],
      );
      const verifiedSend = await sendWithProof(randomUUID(), proof);
      assert.equal(verifiedSend.status, 201);
      const callsAfterVerified = providerCalls.length;
      await importInventoryFeed(
        apiPool,
        inventoryFeed({ ...unit, priceCents: 2100000, sourceUpdatedAt: "2026-12-22T16:00:00Z" }),
      );
      const priceChanged = await sendWithProof(randomUUID(), proof);
      assert.equal(priceChanged.status, 409);
      assert.equal(
        ((await priceChanged.json()) as { reasonCode: string }).reasonCode,
        "price_changed",
      );
      assert.equal(
        providerCalls.length,
        callsAfterVerified,
        "obsolete vehicle proof never reaches the provider",
      );
      await importInventoryFeed(apiPool, {
        dealerId: tenantIds[0],
        sourceId: "qa-file",
        sourceStatus: "interrupted",
        units: [],
      });
      const cutSource = await sendWithProof(randomUUID(), proof);
      assert.equal(cutSource.status, 409);
      assert.equal(providerCalls.length, callsAfterVerified);
      const preservedAppointment = await fixture.query<{ status: string; title: string }>(
        "SELECT status,title FROM public.appointments WHERE id=$1::uuid",
        [appointmentId],
      );
      assert.deepEqual(
        preservedAppointment.rows,
        [{ status: "confirmed", title: "Visita del comprador QA" }],
        "the inventory reply leaves the existing appointment intact",
      );

      const dealerFeed = {
        dealerId: tenantIds[1],
        sourceId: "manager-file",
        snapshotComplete: true,
        units: [unit],
      };
      const managerImport = await request(
        port,
        1,
        `/auth/inventory/import?dealerId=${tenantIds[1]}`,
        { method: "POST", body: JSON.stringify(dealerFeed) },
      );
      assert.equal(managerImport.status, 200);
      assert.equal(
        ((await managerImport.json()) as { result: { inserted: number } }).result.inserted,
        1,
      );
      const advisorImport = await request(
        port,
        0,
        `/auth/inventory/import?dealerId=${tenantIds[0]}`,
        { method: "POST", body: JSON.stringify({ ...dealerFeed, dealerId: tenantIds[0] }) },
      );
      assert.equal(advisorImport.status, 403);
      const crossDealerImport = await request(
        port,
        1,
        `/auth/inventory/import?dealerId=${tenantIds[0]}`,
        { method: "POST", body: JSON.stringify({ ...dealerFeed, dealerId: tenantIds[0] }) },
      );
      assert.equal(crossDealerImport.status, 403);
      const managerCut = await request(
        port,
        1,
        `/auth/inventory/sources/manager-file/interrupt?dealerId=${tenantIds[1]}`,
        { method: "POST", body: "{}" },
      );
      assert.equal(managerCut.status, 200);
      assert.equal((await listAvailableInventory(apiPool, tenantIds[1]!)).length, 0);

      const history = await request(
        port,
        0,
        `/auth/contacts/${contactIds[0]}?dealerId=${tenantIds[0]}`,
      );
      assert.equal(history.status, 200);
      const historyBody = (await history.json()) as {
        contact: {
          conversations: Array<{
            messages: Array<{ content: string; senderName: string; status: string }>;
          }>;
        };
      };
      const persisted = historyBody.contact.conversations[0]?.messages.find(
        (message) => message.content === "Hola desde el equipo",
      );
      assert.equal(persisted?.senderName, "Asesora CRM 1");
      assert.equal(persisted?.status, "sent");
      const otherHistory = await request(
        port,
        1,
        `/auth/contacts/${contactIds[0]}?dealerId=${tenantIds[1]}`,
      );
      assert.equal(otherHistory.status, 404);
    } finally {
      if (server) {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server!.close(() => resolve()));
      }
      await fixture
        .query("DELETE FROM public.admin_audit_events WHERE reference_id = ANY($1::text[])", [
          auditIds,
        ])
        .catch(() => undefined);
      await fixture
        .query("DELETE FROM public.app_sessions WHERE token_hash = ANY($1::text[])", [tokenHashes])
        .catch(() => undefined);
      await fixture
        .query("DELETE FROM public.tenants WHERE dealer_id = ANY($1::uuid[])", [tenantIds])
        .catch(() => undefined);
      await fixture
        .query("DELETE FROM public.app_users WHERE id = ANY($1::uuid[])", [userIds])
        .catch(() => undefined);
      fixture.release();
      await apiPool.end();
      await pool.end();
    }
  },
);
