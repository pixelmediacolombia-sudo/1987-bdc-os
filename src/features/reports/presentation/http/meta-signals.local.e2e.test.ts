import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import express from "express";
import { createContactReportsRouter } from "./contact-reports.routes";
import { createMetaFixture, localMetaPool, removeMetaFixture } from "./meta-signals.local.fixture";

test(
  "Meta report HTTP traces source B, VIN and manual evidence without mixing dealers, roles, routes or acknowledgments",
  {
    skip: process.env.META_SIGNALS_E2E !== "1",
  },
  async () => {
    const pool = localMetaPool();
    const fixture = await createMetaFixture(pool);
    const testHashes = fixture.tokens.map((token) =>
      createHash("sha256").update(token).digest("hex"),
    );
    const originalIdentities = (
      await pool.query<{ id: string; password_hash: string }>(
        "SELECT id::text,password_hash FROM public.app_users WHERE id=ANY($1::uuid[])",
        [fixture.users],
      )
    ).rows;
    const previousSessions = (
      await pool.query<{ token_hash: string }>(
        "SELECT token_hash FROM public.app_sessions WHERE user_id=ANY($1::uuid[]) AND NOT(token_hash=ANY($2::text[]))",
        [fixture.users, testHashes],
      )
    ).rows;
    const demoTenants = (
      await pool.query<{ dealer_id: string }>(
        "SELECT dealer_id::text FROM public.tenants WHERE dealer_name IN ('HGS Apex · DEMO QA permanente','HGS Apex · DEMO QA aislado')",
      )
    ).rows;
    const app = express();
    app.use("/auth", createContactReportsRouter(pool));
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const port = (server.address() as { port: number }).port;
    const get = async (parameters: Record<string, string> = {}, token = fixture.tokens[0]) => {
      const result = await fetch(
        `http://127.0.0.1:${port}/auth/reports/meta-signals?${new URLSearchParams({ dealerId: fixture.dealers[0]!, ...parameters })}`,
        {
          headers: token ? { cookie: `bdc_os_session=${token}` } : {},
        },
      );
      return { status: result.status, body: (await result.json()) as any };
    };
    try {
      const manager = await get();
      assert.equal(manager.status, 200);
      assert.ok(manager.body.summary.totalSignals >= 3);
      assert.ok(manager.body.summary.qaSignals >= 3);
      assert.deepEqual((await get({ offset: "25" })).body.summary, manager.body.summary);
      const failedSummary = (await get({ status: "failed" })).body.summary;
      assert.ok(failedSummary.unresolvedSignals >= 1);
      assert.equal(failedSummary.acknowledgedSignals, 0);
      const instagram = await get({ channel: "instagram" });
      assert.equal(instagram.status, 200);
      assert.equal(
        instagram.body.items.some((item: any) => fixture.signals.includes(item.id)),
        false,
      );
      assert.equal(
        manager.body.items.filter((item: any) => fixture.signals.includes(item.id)).length,
        3,
      );
      assert.ok(Number.isFinite(Date.parse(manager.body.generatedAt)));
      const trace = manager.body.items.find((item: any) => item.id === fixture.signals[0]);
      assert.equal(trace.origin.adId, "Anuncio B QA");
      assert.equal(trace.origin.messageId, fixture.messages[0]);
      assert.equal(trace.opportunity.id, fixture.opportunities[0]);
      const visit = trace.appointments.find((item: any) => item.id === fixture.appointments[0]);
      assert.equal(visit.vehicleVin, "1HGCM82633A004352");
      assert.equal(visit.saleSource, "manual");
      assert.ok(visit.saleFolio.startsWith("QA-DMS-MANUAL-"));
      assert.equal(manager.body.routes[0].selectedEmitter, "ghl");
      assert.equal(manager.body.routes[0].deliveryEnabled, false);
      assert.equal(trace.emitter, "hgs_direct");
      assert.equal(trace.routeVersion, 1);
      assert.equal(trace.providerAckId, null);
      assert.equal(
        manager.body.items.find((item: any) => item.status === "sent").providerAckId,
        "QA-ACK-SINTETICO",
      );
      assert.equal(
        (await get({ status: "failed" })).body.items.find(
          (item: any) => item.id === fixture.signals[1],
        ).deliveryError,
        "meta_http_503",
      );

      assert.equal((await get({ dealerId: fixture.dealers[1]! })).status, 403);
      assert.equal((await get({}, "")).status, 401);
      const invalidFilters: Array<Record<string, string>> = [
        { offset: "-1" },
        { offset: "10001" },
        { channel: "invalid" },
        { status: "invalid" },
        { assignedUserId: fixture.users[0]! },
      ];
      for (const parameters of invalidFilters) {
        assert.equal((await get(parameters)).status, 400);
      }
      const advisor = await get({}, fixture.tokens[1]);
      assert.equal(advisor.status, 403);
      assert.equal(advisor.body.items, undefined);
      assert.equal(advisor.body.routes, undefined);
      const publicText = JSON.stringify(manager.body);
      for (const forbidden of [
        "payload_snapshot",
        "dataset_id_snapshot",
        "encrypted_meta_access_token",
        fixture.tokens[0]!,
      ])
        assert.equal(publicText.includes(forbidden), false);
      assert.equal(manager.body.evidence.advertisedVehicle, "not_recorded");
      // Read requests must not change delivery state or configuration.
      assert.deepEqual(
        (
          await pool.query(
            "SELECT status,provider_ack_id FROM public.commercial_signal_ledger WHERE id=$1",
            [fixture.signals[0]],
          )
        ).rows[0],
        { status: "compared", provider_ack_id: null },
      );
      const noSource = await pool.query(
        "UPDATE public.commercial_signal_ledger SET source_message_id=NULL,touchpoint_id=NULL WHERE id=$1 RETURNING id",
        [fixture.signals[1]],
      );
      assert.equal(
        (await get({ status: "failed" })).body.items.find(
          (item: any) => item.id === fixture.signals[1],
        ).origin,
        null,
      );
      assert.equal(noSource.rowCount, 1);
      await pool.query("UPDATE public.conversations SET assigned_user_id=$1 WHERE id=$2", [
        fixture.users[0],
        fixture.conversations[0],
      ]);
      assert.equal((await get({}, fixture.tokens[1])).status, 403);
      assert.equal((await get({ offset: "25" })).body.items.length, 0);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      try {
        await removeMetaFixture(pool, fixture);
        const identities = (
          await pool.query<{ id: string; password_hash: string }>(
            "SELECT id::text,password_hash FROM public.app_users WHERE id=ANY($1::uuid[])",
            [fixture.users],
          )
        ).rows;
        assert.equal(identities.length, 2, "Permanent QA identities must remain");
        for (const identity of originalIdentities)
          assert.ok(
            identities.some(
              (saved) => saved.id === identity.id && saved.password_hash === identity.password_hash,
            ),
            "Permanent QA password must remain unchanged",
          );
        const sessions = (
          await pool.query<{ token_hash: string }>(
            "SELECT token_hash FROM public.app_sessions WHERE user_id=ANY($1::uuid[])",
            [fixture.users],
          )
        ).rows;
        for (const session of previousSessions)
          assert.ok(
            sessions.some((saved) => saved.token_hash === session.token_hash),
            "Existing browser session must remain",
          );
        const demos = await pool.query(
          "SELECT dealer_id FROM public.tenants WHERE dealer_id=ANY($1::uuid[])",
          [demoTenants.map((item) => item.dealer_id)],
        );
        assert.equal(demos.rowCount, demoTenants.length, "Permanent QA demos must remain");
      } finally {
        await pool.end();
      }
    }
  },
);
