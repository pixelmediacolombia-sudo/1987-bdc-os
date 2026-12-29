import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import express from "express";
import { Pool } from "pg";
import test from "node:test";
import { MetaOAuthClient } from "@/features/meta/application/oauth/meta-oauth.client";
import { HmacOAuthStateService } from "@/features/meta/infrastructure/hmac-oauth-state.service";
import { MetaOAuthController } from "@/features/meta/presentation/http/meta-oauth.controller";
import { ensureMetaMessagingTables } from "@/features/meta/infrastructure/persistence/postgres/meta-messaging.migration";
import { PostgresMetaMessagingConnectionRepository } from "@/features/meta/infrastructure/persistence/postgres/postgres-meta-messaging-connection.repository";
import { Aes256GcmTokenCryptor } from "@/modules/security/infrastructure/aes256-gcm-token.cryptor";

const enabled = process.env.META_OAUTH_LOCAL_E2E === "1" && Boolean(process.env.DATABASE_URL);

test(
  "Meta OAuth connects, reconnects, and rejects unsafe or incomplete dealer grants using localhost only",
  { skip: !enabled },
  async (context) => {
    const ssl = ["1", "true", "yes"].includes((process.env.PGSSL ?? "").toLowerCase())
      ? { rejectUnauthorized: false }
      : undefined;
    const fixture = new Pool({
      connectionString: process.env.DATABASE_MIGRATION_URL ?? process.env.DATABASE_URL,
      ssl,
    });
    const apiPool = new Pool({
      connectionString: process.env.RUNTIME_DATABASE_URL ?? process.env.DATABASE_URL,
      ssl,
      ...(process.env.RUNTIME_DATABASE_URL ? {} : { options: "-c role=bdc" }),
    });
    const migrationPool = new Pool({
      connectionString: process.env.DATABASE_MIGRATION_URL ?? process.env.DATABASE_URL,
      ssl,
    });
    await ensureMetaMessagingTables(migrationPool);
    await migrationPool.end();

    const tenantIds = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const encryptionKey = "OAuth local integration test encryption key 2026";
    const cryptor = new Aes256GcmTokenCryptor(encryptionKey);
    const connections = new PostgresMetaMessagingConnectionRepository(apiPool, cryptor);
    const seenRequests: string[] = [];
    let graphServer: ReturnType<typeof createServer> | undefined;
    let callbackServer: ReturnType<typeof createServer> | undefined;

    try {
      await fixture.query(
        `INSERT INTO public.tenants (dealer_id,dealer_name,timezone,policy_version,status,sofia_enabled,qualification_flow_enabled,qualification_signal_enabled,facebook_page_id)
       VALUES ($1,'OAuth local A','America/Bogota','oauth-e2e','active',false,false,false,'page-a-selected'),
              ($2,'OAuth local B','America/Bogota','oauth-e2e','active',false,false,false,NULL),
              ($3,'OAuth local C','America/Bogota','oauth-e2e','active',false,false,false,NULL),
              ($4,'OAuth local D','America/Bogota','oauth-e2e','active',false,false,false,NULL),
              ($5,'OAuth local WhatsApp','America/Bogota','oauth-e2e','active',false,false,false,NULL)`,
        tenantIds,
      );
      await connections.save({
        tenantId: tenantIds[0]!,
        facebookPageId: "page-a-selected",
        pageAccessToken: "stale-local-token",
        grantedScopes: ["pages_messaging"],
      });

      graphServer = createServer((request, response) => {
        const url = new URL(request.url ?? "/", "http://127.0.0.1");
        seenRequests.push(`${request.method ?? "GET"} ${url.pathname}`);
        let payload: unknown;
        let statusCode = 200;
        if (url.pathname === "/v27.0/oauth/access_token") {
          const exchangeToken = url.searchParams.get("fb_exchange_token");
          payload = {
            access_token: exchangeToken
              ? exchangeToken.replace("short-", "long-")
              : `short-${url.searchParams.get("code")}`,
          };
        } else {
          const accessToken = url.searchParams.get("access_token") ?? "";
          if (url.pathname === "/v27.0/me/accounts") {
            if (accessToken === "long-code-denied") {
              statusCode = 403;
              payload = { error: { message: "local simulator denied asset access" } };
            } else if (accessToken === "long-code-a") {
              payload = {
                data: [
                  {
                    id: "page-a-other",
                    name: "Other local page",
                    access_token: "page-token-other",
                  },
                  {
                    id: "page-a-selected",
                    name: "Selected local page",
                    access_token: "page-token-a",
                    instagram_business_account: { id: "ig-a" },
                  },
                ],
              };
            } else if (accessToken === "long-code-multiple") {
              payload = {
                data: [
                  { id: "page-d-one", name: "Local page one", access_token: "page-token-d-one" },
                  { id: "page-d-two", name: "Local page two", access_token: "page-token-d-two" },
                ],
              };
            } else if (accessToken === "long-code-wa") {
              payload = {
                data: [
                  { id: "page-wa", name: "WhatsApp local page", access_token: "page-token-wa" },
                ],
              };
            } else {
              payload = {
                data: [
                  {
                    id: "page-b",
                    name: "Basic local page",
                    access_token: "page-token-b",
                    instagram_business_account: { id: "ig-b" },
                  },
                ],
              };
            }
          } else if (url.pathname === "/v27.0/me/businesses") {
            payload = ["long-code-a", "long-code-wa"].includes(accessToken)
              ? { data: [{ id: "business-a" }] }
              : { data: [] };
          } else if (url.pathname === "/v27.0/business-a/owned_whatsapp_business_accounts") {
            payload = { data: [{ id: "waba-a" }] };
          } else if (url.pathname === "/v27.0/waba-a/phone_numbers") {
            payload = { data: [{ id: "phone-a" }] };
          } else if (url.pathname === "/v27.0/me/permissions") {
            payload =
              accessToken === "long-code-a"
                ? {
                    data: [
                      { permission: "pages_messaging", status: "granted" },
                      { permission: "instagram_manage_messages", status: "granted" },
                      { permission: "whatsapp_business_messaging", status: "declined" },
                    ],
                  }
                : accessToken === "long-code-wa"
                  ? {
                      data: [
                        { permission: "pages_messaging", status: "granted" },
                        { permission: "whatsapp_business_messaging", status: "granted" },
                      ],
                    }
                  : accessToken === "long-code-b"
                    ? {
                        data: [
                          { permission: "pages_messaging", status: "granted" },
                          { permission: "instagram_manage_messages", status: "declined" },
                        ],
                      }
                    : accessToken === "long-code-multiple"
                      ? { data: [{ permission: "pages_messaging", status: "granted" }] }
                      : { data: [{ permission: "pages_show_list", status: "granted" }] };
          } else {
            statusCode = 404;
            payload = { error: { message: "unknown local Meta simulator route" } };
          }
        }
        response.writeHead(statusCode, { "content-type": "application/json" });
        response.end(JSON.stringify(payload));
      });
      graphServer.listen(0, "127.0.0.1");
      await once(graphServer, "listening");
      const graphAddress = graphServer.address();
      assert.ok(graphAddress && typeof graphAddress !== "string");
      const graphOrigin = `http://127.0.0.1:${graphAddress.port}`;
      const localOnlyFetch: typeof fetch = (input, init) => {
        const url =
          input instanceof URL ? input : new URL(typeof input === "string" ? input : input.url);
        if (
          url.protocol !== "http:" ||
          url.hostname !== "127.0.0.1" ||
          url.port !== String(graphAddress.port)
        ) {
          throw new Error("Meta OAuth local E2E blocked a non-local request");
        }
        return fetch(input, init);
      };
      const redirectUri = "http://127.0.0.1/oauth/meta/callback";
      const appUrl = "http://127.0.0.1:4173/";
      const stateService = new HmacOAuthStateService(
        "OAuth local state signing key at least 32 bytes long",
      );
      const oauth = new MetaOAuthClient(
        "local-app-id",
        "local-app-secret-only",
        redirectUri,
        graphOrigin,
        "v27.0",
        graphOrigin,
        localOnlyFetch,
      );
      const controller = new MetaOAuthController(
        apiPool,
        stateService,
        oauth,
        connections,
        redirectUri,
        appUrl,
        ["pages_messaging", "instagram_manage_messages", "whatsapp_business_messaging"],
      );
      const app = express();
      app.get("/oauth/meta/callback", controller.callback);
      callbackServer = app.listen(0, "127.0.0.1");
      await once(callbackServer, "listening");
      const callbackAddress = callbackServer.address();
      assert.ok(callbackAddress && typeof callbackAddress !== "string");
      const callbackBase = `http://127.0.0.1:${callbackAddress.port}/oauth/meta/callback`;
      const stateFor = (tenantId: string) =>
        new URL(controller.authorizationUrl(tenantId)).searchParams.get("state")!;
      const callback = (code: string, state: string) =>
        fetch(`${callbackBase}?${new URLSearchParams({ code, state })}`, { redirect: "manual" });

      const stateA = stateFor(tenantIds[0]!);
      assert.equal(
        new URL(controller.authorizationUrl(tenantIds[0]!)).origin,
        graphOrigin,
        "even the authorization URL points only to the local simulator",
      );
      const connectedA = await callback("code-a", stateA);
      assert.equal(connectedA.status, 303);
      const redirectA = new URL(connectedA.headers.get("location")!);
      assert.equal(redirectA.searchParams.get("meta_connection"), "connected");
      assert.equal(redirectA.searchParams.get("dealer_id"), tenantIds[0]);
      const connectionA = await connections.getForTenant(tenantIds[0]!);
      assert.deepEqual(
        {
          healthState: connectionA?.healthState,
          pageId: connectionA?.pageId,
          pageAccessToken: connectionA?.pageAccessToken,
          instagramBusinessId: connectionA?.instagramBusinessId,
          grantedScopes: connectionA?.grantedScopes,
          whatsappPhoneNumberId: connectionA?.whatsappPhoneNumberId,
        },
        {
          healthState: "healthy",
          pageId: "page-a-selected",
          pageAccessToken: "page-token-a",
          instagramBusinessId: "ig-a",
          grantedScopes: ["pages_messaging", "instagram_manage_messages"],
          whatsappPhoneNumberId: undefined,
        },
      );
      const storedA = await fixture.query<{ encrypted_page_access_token: string }>(
        "SELECT encrypted_page_access_token FROM public.meta_messaging_connections WHERE tenant_id=$1::uuid",
        [tenantIds[0]],
      );
      assert.ok(storedA.rows[0]?.encrypted_page_access_token);
      assert.equal(
        storedA.rows[0]!.encrypted_page_access_token.includes("page-token-a"),
        false,
        "OAuth page tokens remain encrypted at rest",
      );
      assert.equal(
        (
          await fixture.query<{ facebook_page_id: string }>(
            "SELECT facebook_page_id FROM public.tenants WHERE dealer_id=$1::uuid",
            [tenantIds[0]],
          )
        ).rows[0]?.facebook_page_id,
        "page-a-selected",
      );
      assert.equal(
        (
          await fixture.query<{ tenant_id: string }>(
            "SELECT public.resolve_meta_tenant_id($1) AS tenant_id",
            ["page-a-selected"],
          )
        ).rows[0]?.tenant_id,
        tenantIds[0],
      );

      const connectedB = await callback("code-b", stateFor(tenantIds[1]!));
      assert.equal(connectedB.status, 303);
      const connectionB = await connections.getForTenant(tenantIds[1]!);
      assert.deepEqual(
        [
          connectionB?.pageId,
          connectionB?.pageAccessToken,
          connectionB?.instagramBusinessId,
          connectionB?.grantedScopes,
        ],
        ["page-b", "page-token-b", undefined, ["pages_messaging"]],
        "ungranted Instagram permission is not enabled",
      );
      assert.notEqual(
        connectionB?.pageAccessToken,
        connectionA?.pageAccessToken,
        "dealer OAuth credentials remain isolated",
      );

      const connectedWhatsApp = await callback("code-wa", stateFor(tenantIds[4]!));
      assert.equal(connectedWhatsApp.status, 303);
      const connectionWhatsApp = await connections.getForTenant(tenantIds[4]!);
      assert.equal(connectionWhatsApp?.pageId, "page-wa");
      assert.equal(
        connectionWhatsApp?.whatsappPhoneNumberId,
        "phone-a",
        "the granted synthetic WhatsApp test number is stored only for its dealer",
      );
      assert.equal(
        connectionA?.whatsappPhoneNumberId,
        undefined,
        "a declined WhatsApp permission never exposes the number to another dealer",
      );

      const missingScope = await callback("code-missing", stateFor(tenantIds[2]!));
      assert.equal(
        missingScope.status,
        303,
        "a grant with no supported messaging permission returns to the app",
      );
      assert.equal(
        new URL(missingScope.headers.get("location")!).searchParams.get("meta_error"),
        "permissions_missing",
      );
      assert.equal(
        await connections.getForTenant(tenantIds[2]!),
        undefined,
        "rejected grants do not persist credentials",
      );

      const ambiguousAssets = await callback("code-multiple", stateFor(tenantIds[3]!));
      assert.equal(
        ambiguousAssets.status,
        303,
        "multiple unselected Pages return to the app with a safe error code",
      );
      assert.equal(
        new URL(ambiguousAssets.headers.get("location")!).searchParams.get("meta_error"),
        "assets_ambiguous",
      );
      assert.equal(
        await connections.getForTenant(tenantIds[3]!),
        undefined,
        "ambiguous assets do not persist credentials",
      );

      const requestCountBeforeInvalidState = seenRequests.length;
      const invalidState = await callback("code-a", "invalid-state-signature");
      assert.equal(invalidState.status, 400);
      assert.equal(
        seenRequests.length,
        requestCountBeforeInvalidState,
        "invalid OAuth state is rejected before any Meta request",
      );

      const upstreamDenied = await callback("code-denied", stateFor(tenantIds[2]!));
      assert.equal(
        upstreamDenied.status,
        303,
        "simulated upstream asset denial returns to the app",
      );
      assert.equal(
        new URL(upstreamDenied.headers.get("location")!).searchParams.get("meta_error"),
        "connection_failed",
      );
      assert.ok(
        seenRequests.length > requestCountBeforeInvalidState,
        "OAuth exchange and asset discovery were exercised against the local server",
      );
      context.diagnostic(
        `OAuth local simulator exercised connection lifecycle for ${tenantIds.length} synthetic dealers`,
      );
    } finally {
      if (callbackServer?.listening) {
        callbackServer.closeAllConnections();
        await new Promise<void>((resolve) => callbackServer!.close(() => resolve()));
      }
      if (graphServer?.listening) {
        graphServer.closeAllConnections();
        await new Promise<void>((resolve) => graphServer!.close(() => resolve()));
      }
      await fixture
        .query("DELETE FROM public.tenants WHERE dealer_id=ANY($1::uuid[])", [tenantIds])
        .catch(() => undefined);
      await apiPool.end();
      await fixture.end();
    }
  },
);
