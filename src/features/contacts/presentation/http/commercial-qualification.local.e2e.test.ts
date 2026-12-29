import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import { Pool } from "pg";
import { createIdentityRouter } from "@/features/identity/presentation/http/identity.routes";

const enabled = process.env.COMMERCIAL_QUALIFICATION_E2E === "1";

test(
  "PO-M02 keeps commercial status separate from SofIA and records a single reviewed transition",
  { skip: !enabled },
  async () => {
    if (!process.env.DATABASE_URL || !process.env.DATABASE_URL.includes("po_m02_qa_")) {
      throw new Error("PO-M02 E2E requires an isolated local QA database");
    }
    const owner = new Pool({ connectionString: process.env.DATABASE_URL });
    const apiPool = new Pool({
      connectionString: process.env.DATABASE_URL,
      options: "-c role=bdc",
    });
    const tenant = randomUUID();
    const foreignTenant = randomUUID();
    const user = randomUUID();
    const otherAdvisor = randomUUID();
    const manager = randomUUID();
    const contact = randomUUID();
    const conversation = randomUUID();
    const otherConversation = randomUUID();
    const opportunityOne = randomUUID();
    const opportunityTwo = randomUUID();
    const touchpoint = randomUUID();
    const source = randomUUID();
    const followup = randomUUID();
    const otherMessage = randomUUID();
    const reply = randomUUID();
    const token = randomBytes(32).toString("base64url");
    const tokenHash = createHash("sha256").update(token).digest("hex");
    const managerToken = randomBytes(32).toString("base64url");
    const managerTokenHash = createHash("sha256").update(managerToken).digest("hex");
    const otherToken = randomBytes(32).toString("base64url");
    const otherTokenHash = createHash("sha256").update(otherToken).digest("hex");
    let server: ReturnType<express.Application["listen"]> | undefined;
    try {
      await owner.query(
        "INSERT INTO public.app_users (id,email,display_name,account_type,status) VALUES ($1,$2,'Ana BDC','user','active')",
        [user, `po-m02-${user}@example.test`],
      );
      await owner.query(
        "INSERT INTO public.app_users (id,email,display_name,account_type,status) VALUES ($1,$2,'Otro asesor','user','active'),($3,$4,'Gestor QA','user','active')",
        [
          otherAdvisor,
          `po-a01-${otherAdvisor}@example.test`,
          manager,
          `po-a01-${manager}@example.test`,
        ],
      );
      for (const dealer of [tenant, foreignTenant]) {
        const client = await owner.connect();
        try {
          await client.query("BEGIN");
          await client.query("SELECT set_config('app.tenant_id',$1,true)", [dealer]);
          await client.query(
            "INSERT INTO public.tenants (dealer_id,dealer_name,timezone,policy_version,status,sofia_enabled,qualification_flow_enabled,qualification_signal_enabled) VALUES ($1,'PO-M02 QA','America/Bogota','shared_dealer_v1','active',false,false,false)",
            [dealer],
          );
          if (dealer === tenant) {
            await client.query(
              "INSERT INTO public.contacts (id,tenant_id,provider_contact_id,display_name,phone,preferred_language,consent_state) VALUES ($1,$2,$3,'Ana', '+1 555 0134','es','unknown')",
              [contact, tenant, `po-m02:${contact}`],
            );
            await client.query(
              "INSERT INTO public.conversations (id,tenant_id,contact_id,provider_conversation_id,channel,assigned_user_id) VALUES ($1,$2,$3,$4,'whatsapp',$5)",
              [conversation, tenant, contact, `po-m02:${conversation}`, user],
            );
            await client.query(
              "INSERT INTO public.conversations (id,tenant_id,contact_id,provider_conversation_id,channel,assigned_user_id) VALUES ($1,$2,$3,$4,'instagram',$5)",
              [otherConversation, tenant, contact, `po-a01:${otherConversation}`, otherAdvisor],
            );
            await client.query(
              "INSERT INTO public.opportunities (id,tenant_id,contact_id,title,contact_name,amount_cents,stage,assigned_user_id) VALUES ($1,$3,$4,'Mazda CX-5','Ana',0,'working',$5),($2,$3,$4,'Honda CR-V','Ana',0,'working',$5)",
              [opportunityOne, opportunityTwo, tenant, contact, user],
            );
            await client.query(
              "INSERT INTO public.messages (id,tenant_id,conversation_id,external_id,direction,sender_type,content,status,created_at) VALUES ($1,$2,$3,$4,'inbound','client','Insiste a las 10:40','received',now()-interval '3 minutes'),($5,$2,$3,$6,'inbound','client','Busco Mazda CX-5 este mes','received',now()-interval '2 minutes')",
              [source, tenant, conversation, `po-m02:${source}`, followup, `po-m02:${followup}`],
            );
            await client.query(
              "INSERT INTO public.messages (id,tenant_id,conversation_id,external_id,direction,sender_type,content,status) VALUES ($1,$2,$3,$4,'inbound','client','Mensaje solo del otro asesor','received')",
              [otherMessage, tenant, otherConversation, `po-a01:${otherMessage}`],
            );
            await client.query(
              "INSERT INTO public.user_tenant_memberships (user_id,tenant_id,role) VALUES ($1,$2,'advisor')",
              [user, tenant],
            );
            await client.query(
              "INSERT INTO public.user_tenant_memberships (user_id,tenant_id,role) VALUES ($1,$2,'advisor'),($3,$2,'manager')",
              [otherAdvisor, tenant, manager],
            );
          } else {
            await client.query(
              "INSERT INTO public.user_tenant_memberships (user_id,tenant_id,role) VALUES ($1,$2,'manager')",
              [manager, dealer],
            );
          }
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        } finally {
          client.release();
        }
      }
      await owner.query(
        "INSERT INTO public.app_sessions (user_id,token_hash,expires_at) VALUES ($1,$2,now()+interval '10 minutes')",
        [user, tokenHash],
      );
      await owner.query(
        "INSERT INTO public.app_sessions (user_id,token_hash,expires_at) VALUES ($1,$2,now()+interval '10 minutes')",
        [manager, managerTokenHash],
      );
      await owner.query(
        "INSERT INTO public.app_sessions (user_id,token_hash,expires_at) VALUES ($1,$2,now()+interval '10 minutes')",
        [otherAdvisor, otherTokenHash],
      );
      const app = express();
      app.use(express.json());
      app.use("/auth", createIdentityRouter(apiPool, { production: false }));
      server = app.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const endpoint = (dealer = tenant) =>
        `http://127.0.0.1:${address.port}/auth/conversations/${conversation}/commercial-qualification?dealerId=${dealer}`;
      const request = (body?: Record<string, unknown>, dealer = tenant) =>
        fetch(endpoint(dealer), {
          method: body ? "PATCH" : "GET",
          headers: {
            cookie: `bdc_os_session=${token}`,
            ...(body ? { "content-type": "application/json" } : {}),
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
      const getAs = (path: string, session = token) =>
        fetch(`http://127.0.0.1:${address.port}/auth${path}`, {
          headers: { cookie: `bdc_os_session=${session}` },
        });
      const routeCall = (
        dealerId: string,
        emitter: string,
        expectedVersion: number,
        method: "POST" | "PUT" = "POST",
        session = managerToken,
      ) =>
        fetch(
          `http://127.0.0.1:${address.port}/auth/commercial-signal-routes${method === "POST" ? "/preview" : ""}`,
          {
            method,
            headers: { cookie: `bdc_os_session=${session}`, "content-type": "application/json" },
            body: JSON.stringify({ dealerId, channel: "whatsapp", emitter, expectedVersion }),
          },
        );
      assert.equal(
        (await routeCall(tenant, "ghl", 0, "PUT", token)).status,
        403,
        "advisor cannot stage emitter",
      );
      const initialRoute = await routeCall(tenant, "ghl", 0);
      assert.equal(initialRoute.status, 200);
      assert.deepEqual(
        ((await initialRoute.json()) as { blockers: string[]; deliveryEnabled: boolean }).blockers,
        [],
      );
      const stagedGhl = await routeCall(tenant, "ghl", 0, "PUT");
      assert.equal(stagedGhl.status, 200);
      assert.equal(
        ((await stagedGhl.json()) as { route: { version: number; deliveryEnabled: boolean } }).route
          .deliveryEnabled,
        false,
      );
      assert.equal(
        (await routeCall(tenant, "ghl", 1, "PUT")).status,
        200,
        "same selection is idempotent",
      );
      assert.equal(
        (await routeCall(tenant, "hgs_direct", 0, "PUT")).status,
        409,
        "stale version cannot switch emitter",
      );
      const foreignRoute = await routeCall(foreignTenant, "hgs_direct", 0, "PUT");
      assert.equal(foreignRoute.status, 200);
      assert.equal(
        ((await foreignRoute.json()) as { route: { deliveryEnabled: boolean } }).route
          .deliveryEnabled,
        false,
      );
      const dealerRoutes = await getAs(
        `/commercial-signal-routes?dealerId=${tenant}`,
        managerToken,
      );
      assert.deepEqual(
        ((await dealerRoutes.json()) as { routes: Array<{ selectedEmitter: string }> }).routes.map(
          (route) => route.selectedEmitter,
        ),
        ["ghl"],
      );
      const otherRoutes = await getAs(
        `/commercial-signal-routes?dealerId=${foreignTenant}`,
        managerToken,
      );
      assert.deepEqual(
        ((await otherRoutes.json()) as { routes: Array<{ selectedEmitter: string }> }).routes.map(
          (route) => route.selectedEmitter,
        ),
        ["hgs_direct"],
      );
      const hiddenChannel = await getAs(`/contacts?dealerId=${tenant}&channel=instagram`);
      assert.equal(hiddenChannel.status, 200);
      assert.equal(
        ((await hiddenChannel.json()) as { total: number }).total,
        0,
        "advisor search cannot match another advisor's channel for the same contact",
      );
      const ownChannel = await getAs(`/contacts?dealerId=${tenant}&channel=whatsapp`);
      assert.equal(((await ownChannel.json()) as { total: number }).total, 1);
      const hiddenMessage = await getAs(
        `/conversations?dealerId=${tenant}&search=Mensaje%20solo%20del%20otro%20asesor`,
      );
      assert.equal(((await hiddenMessage.json()) as { total: number }).total, 0);
      const ownDetail = await getAs(`/contacts/${contact}?dealerId=${tenant}`);
      assert.deepEqual(
        (
          (await ownDetail.json()) as { contact: { conversations: Array<{ id: string }> } }
        ).contact.conversations.map((item) => item.id),
        [conversation],
      );
      assert.equal(
        (
          await getAs(
            `/conversations/${otherConversation}/commercial-qualification?dealerId=${tenant}`,
          )
        ).status,
        404,
      );
      const managerChannel = await getAs(
        `/contacts?dealerId=${tenant}&channel=instagram`,
        managerToken,
      );
      assert.equal(
        ((await managerChannel.json()) as { total: number }).total,
        1,
        "manager can supervise the other advisor within the dealer",
      );
      assert.equal(
        (
          await getAs(
            `/conversations/${otherConversation}/commercial-qualification?dealerId=${tenant}`,
            managerToken,
          )
        ).status,
        200,
      );
      const evidence = {
        sourceMessageId: source,
        specificRequest: "",
        purchaseWindow: "unknown",
        intentConfirmed: false,
        bdcReviewed: false,
        rejectionReason: null,
      };
      assert.equal((await request(undefined, foreignTenant)).status, 403);
      const initial = await request(evidence);
      assert.equal(initial.status, 200);
      assert.equal(
        ((await initial.json()) as { qualification: { status: string } }).qualification.status,
        "unclassified",
        "insistence alone cannot qualify",
      );
      const high = await request({
        ...evidence,
        specificRequest: "Mazda CX-5",
        purchaseWindow: "this_month",
        intentConfirmed: true,
      });
      assert.equal(high.status, 200);
      assert.equal(
        (
          (await high.json()) as {
            qualification: { status: string; ruleVersion: string; policyVersion: string };
          }
        ).qualification.status,
        "high_potential",
      );
      const tooSoon = await request({
        ...evidence,
        specificRequest: "Mazda CX-5",
        purchaseWindow: "this_month",
        intentConfirmed: true,
        bdcReviewed: true,
      });
      assert.equal(tooSoon.status, 409, "review needs a confirmed human reply");
      const fixture = await owner.connect();
      try {
        await fixture.query("BEGIN");
        await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenant]);
        await fixture.query(
          "INSERT INTO public.messages (id,tenant_id,conversation_id,direction,sender_type,sender_user_id,content,status) VALUES ($1,$2,$3,'outbound','agent',$4,'Sí, confirmo el modelo y el plazo','sent')",
          [reply, tenant, conversation, user],
        );
        await fixture.query("COMMIT");
      } catch (error) {
        await fixture.query("ROLLBACK");
        throw error;
      } finally {
        fixture.release();
      }
      const readyInput = {
        ...evidence,
        specificRequest: "Mazda CX-5",
        purchaseWindow: "this_month",
        intentConfirmed: true,
        bdcReviewed: true,
      };
      const ready = await request(readyInput);
      assert.equal(ready.status, 200);
      const readyBody = (await ready.json()) as {
        qualification: {
          status: string;
          revision: number;
          ruleVersion: string;
          policyVersion: string;
        };
      };
      assert.equal(readyBody.qualification.status, "ready_to_advance");
      assert.equal(readyBody.qualification.revision, 3);
      assert.equal(readyBody.qualification.ruleVersion, "commercial_qualification_v1");
      assert.equal(readyBody.qualification.policyVersion, "shared_dealer_v1");
      const replay = await request(readyInput);
      assert.equal(replay.status, 200);
      assert.equal(((await replay.json()) as { replayed: boolean }).replayed, true);
      const changedSource = await request({ ...readyInput, sourceMessageId: followup });
      assert.equal(
        changedSource.status,
        200,
        "a reviewed source change is a new revision, not a CAPI event",
      );
      const compare = (opportunityId: string, session = token, dealer = tenant) =>
        fetch(
          `http://127.0.0.1:${address.port}/auth/conversations/${conversation}/commercial-signals/compare?dealerId=${dealer}`,
          {
            method: "POST",
            headers: { cookie: `bdc_os_session=${session}`, "content-type": "application/json" },
            body: JSON.stringify({ opportunityId }),
          },
        );
      const noConsent = await compare(opportunityOne);
      assert.equal(noConsent.status, 200);
      const noConsentBody = (await noConsent.json()) as {
        signal: { id: string; status: string; reasonCode: string };
        deliveryEnabled: boolean;
      };
      assert.equal(noConsentBody.signal.status, "pending");
      assert.equal(noConsentBody.signal.reasonCode, "consent_unconfirmed");
      assert.equal(noConsentBody.deliveryEnabled, false);
      const signalFixture = await owner.connect();
      try {
        await signalFixture.query("BEGIN");
        await signalFixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenant]);
        await signalFixture.query(
          "UPDATE public.contacts SET consent_state='granted' WHERE tenant_id=$1 AND id=$2",
          [tenant, contact],
        );
        await signalFixture.query(
          "UPDATE public.tenants SET meta_dataset_id='qa-dataset',encrypted_meta_access_token='qa-only-token',meta_capi_enabled=true WHERE dealer_id=$1",
          [tenant],
        );
        await signalFixture.query(
          "INSERT INTO public.marketing_touchpoints (id,tenant_id,contact_id,conversation_id,message_id,provider_message_id,channel,ctwa_clid) VALUES ($1,$2,$3,$4,$5,$6,'whatsapp','qa-click-b')",
          [touchpoint, tenant, contact, conversation, followup, `po-m02:${followup}`],
        );
        await signalFixture.query("COMMIT");
      } catch (error) {
        await signalFixture.query("ROLLBACK");
        throw error;
      } finally {
        signalFixture.release();
      }
      const first = await compare(opportunityOne);
      assert.equal(first.status, 200);
      const firstBody = (await first.json()) as {
        signal: { id: string; status: string; sourceMessageId: string; touchpointId: string };
        replayed: boolean;
      };
      assert.equal(
        firstBody.signal.id,
        noConsentBody.signal.id,
        "eligibility changes keep the same event ID",
      );
      assert.equal(firstBody.signal.status, "compared");
      assert.equal(firstBody.signal.sourceMessageId, followup);
      assert.equal(firstBody.signal.touchpointId, touchpoint);
      const replaySignal = await compare(opportunityOne);
      assert.equal(
        ((await replaySignal.json()) as { signal: { id: string }; replayed: boolean }).signal.id,
        firstBody.signal.id,
      );
      const concurrent = await Promise.all([
        compare(opportunityOne),
        compare(opportunityOne),
        compare(opportunityOne),
      ]);
      assert.deepEqual(
        await Promise.all(
          concurrent.map(
            async (response) => ((await response.json()) as { signal: { id: string } }).signal.id,
          ),
        ),
        [firstBody.signal.id, firstBody.signal.id, firstBody.signal.id],
        "concurrent comparisons preserve one event ID",
      );
      const second = await compare(opportunityTwo);
      assert.equal(second.status, 200);
      const secondBody = (await second.json()) as { signal: { id: string; status: string } };
      assert.equal(secondBody.signal.status, "compared");
      assert.notEqual(
        secondBody.signal.id,
        firstBody.signal.id,
        "two eligible opportunities have distinct stable event IDs",
      );
      const blockedRoute = await routeCall(tenant, "hgs_direct", 1);
      assert.deepEqual(((await blockedRoute.json()) as { blockers: string[] }).blockers, [
        "commercial_signals_unresolved",
      ]);
      assert.equal(
        (await routeCall(tenant, "hgs_direct", 1, "PUT")).status,
        422,
        "changing the selected emitter with compared events requires reconciliation",
      );
      assert.equal(
        (await compare(opportunityOne, otherToken)).status,
        404,
        "another advisor cannot compare an unassigned conversation",
      );
      assert.equal((await compare(opportunityOne, token, foreignTenant)).status, 403);
      const detail = await request();
      assert.equal(detail.status, 200);
      assert.equal(((await detail.json()) as { history: unknown[] }).history.length, 4);
      const signals = await owner.connect();
      try {
        await signals.query("BEGIN");
        await signals.query("SELECT set_config('app.tenant_id',$1,true)", [tenant]);
        assert.equal(
          (await signals.query("SELECT 1 FROM public.capi_events WHERE dealer_id=$1", [tenant]))
            .rowCount,
          0,
          "high potential and ready transitions do not emit a Meta event",
        );
        const logicalSignals = await signals.query(
          "SELECT opportunity_id,status FROM public.commercial_signal_ledger WHERE tenant_id=$1 ORDER BY opportunity_id",
          [tenant],
        );
        assert.equal(logicalSignals.rowCount, 2);
        assert.equal(
          (
            await signals.query(
              "SELECT COUNT(*)::int AS count FROM public.commercial_signal_ledger WHERE tenant_id=$1 AND channel='whatsapp' AND emitter IS NULL",
              [tenant],
            )
          ).rows[0].count,
          2,
        );
        await signals.query("COMMIT");
      } catch (error) {
        await signals.query("ROLLBACK");
        throw error;
      } finally {
        signals.release();
      }
      const isolated = await apiPool.connect();
      try {
        await isolated.query("BEGIN");
        await isolated.query("SELECT set_config('app.tenant_id',$1,true)", [foreignTenant]);
        assert.equal(
          (await isolated.query("SELECT 1 FROM public.commercial_signal_ledger")).rowCount,
          0,
          "the runtime role cannot read another dealer's signals",
        );
        await isolated.query("COMMIT");
      } catch (error) {
        await isolated.query("ROLLBACK");
        throw error;
      } finally {
        isolated.release();
      }
    } finally {
      if (server) {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server!.close(() => resolve()));
      }
      await apiPool.end();
      await owner.end();
    }
  },
);
