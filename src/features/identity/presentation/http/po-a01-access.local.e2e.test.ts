import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import { Pool } from "pg";
import { createIdentityRouter } from "@/features/identity/presentation/http/identity.routes";
import { withTenant } from "@/features/identity/infrastructure/persistence/postgres/tenant-transaction";

const enabled =
  process.env.PO_A01_E2E === "1" &&
  Boolean(process.env.DATABASE_URL?.includes("bdc_os_local")) &&
  Boolean(process.env.DATABASE_MIGRATION_URL?.includes("bdc_os_local"));

test(
  "PO-A01 keeps QA-018 scoped across dealer, assignment and role at the HTTP API",
  { skip: !enabled },
  async () => {
    const owner = new Pool({ connectionString: process.env.DATABASE_MIGRATION_URL });
    const runtime = new Pool({ connectionString: process.env.DATABASE_URL });
    const dealerA = randomUUID(),
      dealerB = randomUUID();
    const managerA = randomUUID(),
      advisorA = randomUUID(),
      unassignedA = randomUUID();
    const managerB = randomUUID(),
      advisorB = randomUUID();
    const admin = (
      await owner.query<{ id: string }>(
        "SELECT id::text AS id FROM public.app_users WHERE account_type='admin' AND status='active' LIMIT 1",
      )
    ).rows[0]?.id;
    assert.ok(admin, "The local database needs its existing platform admin");
    const users = [managerA, advisorA, unassignedA, managerB, advisorB, admin];
    const contactA = randomUUID(),
      contactB = randomUUID();
    const conversationA = randomUUID(),
      conversationB = randomUUID(),
      agentA = randomUUID();
    const vinA = "A01-CX5-VIN",
      vinB = "A01-CRV-VIN";
    const tokens = users.map(() => randomBytes(32).toString("base64url"));
    const hashes = tokens.map((token) => createHash("sha256").update(token).digest("hex"));
    const day = (
      await owner.query<{ day: string }>(
        "SELECT to_char(now() AT TIME ZONE 'America/Bogota','YYYY-MM-DD') AS day",
      )
    ).rows[0]!.day;
    let generated = 0,
      delivered = 0;
    let server: ReturnType<express.Application["listen"]> | undefined;
    try {
      for (const [index, id] of users.entries()) {
        if (index < 5)
          await owner.query(
            "INSERT INTO public.app_users (id,email,display_name,account_type,status) VALUES ($1,$2,$3,'user','active')",
            [id, `po-a01-${id}@example.test`, `PO-A01 ${index}`],
          );
        await owner.query(
          "INSERT INTO public.app_sessions (user_id,token_hash,expires_at) VALUES ($1,$2,now()+interval '20 minutes')",
          [id, hashes[index]],
        );
      }
      const seedDealer = async (
        dealerId: string,
        name: string,
        manager: string,
        advisor: string,
        contactId: string,
        conversationId: string,
        vin: string,
        make: string,
        model: string,
      ) => {
        await withTenant(owner, dealerId, async (client) => {
          await client.query(
            "INSERT INTO public.tenants (dealer_id,dealer_name,timezone,policy_version,status) VALUES ($1,$2,'America/Bogota','shared_dealer_v1','active')",
            [dealerId, name],
          );
          await client.query(
            "INSERT INTO public.user_tenant_memberships (user_id,tenant_id,role) VALUES ($1,$3,'manager'),($2,$3,'advisor')",
            [manager, advisor, dealerId],
          );
          if (dealerId === dealerA)
            await client.query(
              "INSERT INTO public.user_tenant_memberships (user_id,tenant_id,role) VALUES ($1,$2,'advisor')",
              [unassignedA, dealerId],
            );
          // Each login belongs to one dealer; foreign roles are no longer supported.
          await client.query(
            "INSERT INTO public.contacts (id,tenant_id,provider_contact_id,display_name,preferred_language,consent_state) VALUES ($1,$2,$3,$4,'es','granted')",
            [contactId, dealerId, `po-a01:${contactId}`, `QA-018 ${name}`],
          );
          await client.query(
            "INSERT INTO public.conversations (id,tenant_id,contact_id,provider_conversation_id,channel,state,assigned_user_id) VALUES ($1,$2,$3,$4,'whatsapp','open',$5)",
            [conversationId, dealerId, contactId, `po-a01:${conversationId}`, advisor],
          );
          await client.query(
            "INSERT INTO public.messages (tenant_id,conversation_id,external_id,direction,sender_type,content,status) VALUES ($1,$2,$3,'inbound','client',$4,'received')",
            [dealerId, conversationId, `po-a01:${conversationId}`, `Pregunta de ${name}`],
          );
          await client.query(
            "INSERT INTO public.inventory_sources (tenant_id,source_id,state,last_confirmed_at) VALUES ($1,'qa-feed','active',now())",
            [dealerId],
          );
          await client.query(
            `INSERT INTO public.inventory_units
          (tenant_id,source_id,vin,branch_code,stock_number,year,make,model,condition,price_cents,currency,mileage,status,source_updated_at,content_hash,confirmed_version,confirmed_at)
          VALUES ($1,'qa-feed',$2,'QA',$2,2024,$3,$4,'used',2100000,'USD',18000,'available',now(),repeat('a',64),1,now())`,
            [dealerId, vin, make, model],
          );
        });
      };
      await seedDealer(
        dealerA,
        "Dealer A",
        managerA,
        advisorA,
        contactA,
        conversationA,
        vinA,
        "Mazda",
        "CX-5",
      );
      await seedDealer(
        dealerB,
        "Dealer B",
        managerB,
        advisorB,
        contactB,
        conversationB,
        vinB,
        "Honda",
        "CR-V",
      );
      await withTenant(owner, dealerA, async (client) => {
        await client.query(
          `INSERT INTO public.conversation_agents
          (id,tenant_id,name,instructions,model,knowledge_base,enabled,created_by_user_id,updated_by_user_id)
          VALUES ($1,$2,'SofIA QA','Ayuda al asesor','gpt-6-luna','',true,$3,$3)`,
          [agentA, dealerA, managerA],
        );
      });

      const app = express();
      app.use(express.json());
      app.use(
        "/auth",
        createIdentityRouter(runtime, {
          production: false,
          conversationAgentsEnabled: true,
          conversationAgentModels: ["gpt-6-luna"],
          conversationAgentDraftGenerator: async (_model, input) => {
            generated++;
            const candidates = input.inventoryProposal?.candidates ?? [];
            assert.deepEqual(
              candidates.map((candidate) => candidate.vin),
              [vinA],
            );
            return JSON.stringify({ vins: [vinA] });
          },
          conversationAgentPolicyProvider: {
            load: async (version) => ({
              version,
              downPayment: { min: null, max: null, currency: "USD" },
              quietHours: { enabled: false, start: null, end: null },
              humanHandoff: { enabled: true, triggers: [] },
              sofia: { downPaymentRanges: {} },
            }),
          },
          conversationReplySender: {
            send: async () => {
              delivered++;
              return { providerMessageId: randomUUID() };
            },
          },
        }),
      );
      server = app.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const base = `http://127.0.0.1:${address.port}/auth`;
      const call = async (actor: number, path: string, method = "GET", body?: object) => {
        const response = await fetch(`${base}${path}`, {
          method,
          headers: {
            cookie: `bdc_os_session=${tokens[actor]}`,
            ...(body ? { "content-type": "application/json" } : {}),
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
        return { status: response.status, data: (await response.json()) as any };
      };
      const q = (dealerId: string) => `?dealerId=${dealerId}`;
      const cohort = (dealerId: string) =>
        `/reports/cohorts?dealerId=${dealerId}&from=${day}&to=${day}`;
      const draft = (dealerId: string, conversationId: string) => ({
        dealerId,
        conversationId,
        confirmExternalProcessing: true,
        inventoryProposal: {
          requested: "RAV4",
          alternatives: ["CX-5"],
          budgetUsd: 22000,
          condition: "used",
        },
      });

      const ownDealers = await call(0, "/contacts/dealers");
      assert.equal(ownDealers.status, 200, JSON.stringify(ownDealers.data));
      assert.deepEqual(
        Object.fromEntries(ownDealers.data.dealers.map((dealer: any) => [dealer.id, dealer.role])),
        { [dealerA]: "manager" },
      );
      assert.equal((await call(0, `/dealer/policies/${dealerA}`)).data.canEdit, true);
      assert.equal((await call(0, `/dealer/policies/${dealerB}`)).status, 403);

      const managerList = await call(0, `/conversations${q(dealerA)}`);
      assert.equal(managerList.status, 200, JSON.stringify(managerList.data));
      assert.deepEqual(
        managerList.data.conversations.map((row: any) => row.id),
        [conversationA],
      );
      assert.deepEqual(
        (await call(1, `/conversations${q(dealerA)}&search=QA-018`)).data.conversations.map(
          (row: any) => row.id,
        ),
        [conversationA],
      );
      assert.deepEqual(
        (await call(2, `/conversations${q(dealerA)}&search=QA-018`)).data.conversations,
        [],
      );
      assert.deepEqual(
        (await call(2, `/conversations${q(dealerA)}&conversationId=${conversationA}`)).data
          .conversations,
        [],
      );
      assert.equal((await call(2, `/contacts/${contactA}${q(dealerA)}`)).status, 404);
      assert.equal((await call(3, `/conversations${q(dealerA)}`)).status, 403);
      assert.deepEqual(
        (await call(3, `/conversations${q(dealerB)}&conversationId=${conversationA}`)).data
          .conversations,
        [],
      );
      assert.equal((await call(5, `/conversations${q(dealerA)}`)).status, 403);

      const stockA = await call(0, `/inventory/available${q(dealerA)}`);
      assert.equal(stockA.status, 200, JSON.stringify(stockA.data));
      assert.deepEqual(
        stockA.data.items.map((unit: any) => unit.vin),
        [vinA],
      );
      assert.deepEqual(
        (await call(3, `/inventory/available${q(dealerB)}`)).data.items.map(
          (unit: any) => unit.vin,
        ),
        [vinB],
      );
      assert.equal((await call(0, `/inventory/available${q(dealerB)}`)).status, 403);
      assert.equal((await call(5, `/inventory/available${q(dealerA)}`)).status, 403);

      const noDraft = await call(
        2,
        `/conversation-agents/${agentA}/draft`,
        "POST",
        draft(dealerA, conversationA),
      );
      assert.equal(noDraft.status, 404, JSON.stringify(noDraft.data));
      assert.equal(generated, 0);
      assert.equal(
        (
          await call(
            3,
            `/conversation-agents/${agentA}/draft`,
            "POST",
            draft(dealerA, conversationA),
          )
        ).status,
        403,
      );
      assert.equal(
        (
          await call(
            5,
            `/conversation-agents/${agentA}/draft`,
            "POST",
            draft(dealerA, conversationA),
          )
        ).status,
        403,
      );
      const proposal = await call(
        1,
        `/conversation-agents/${agentA}/draft`,
        "POST",
        draft(dealerA, conversationA),
      );
      assert.equal(proposal.status, 200, JSON.stringify(proposal.data));
      assert.deepEqual(
        proposal.data.options.map((option: any) => option.unit.vin),
        [vinA],
      );
      assert.equal(generated, 1);
      const blockedSend = await call(
        2,
        `/conversations/${conversationA}/messages${q(dealerA)}`,
        "POST",
        { clientMessageId: randomUUID(), content: "No enviar" },
      );
      assert.equal(blockedSend.status, 404, JSON.stringify(blockedSend.data));
      assert.equal(delivered, 0);

      const demandBody = {
        dealerId: dealerA,
        conversationId: conversationA,
        requested: "RAV4",
        alternatives: ["CX-5"],
        budgetUsd: 22000,
        condition: "used",
        optionVins: [vinA],
      };
      assert.equal((await call(2, "/inventory/demand", "POST", demandBody)).status, 404);
      assert.equal((await call(3, "/inventory/demand", "POST", demandBody)).status, 403);
      const recorded = await call(1, "/inventory/demand", "POST", demandBody);
      assert.equal(recorded.status, 200, JSON.stringify(recorded.data));
      assert.equal(recorded.data.kind, "recorded");
      assert.equal((await call(0, `/inventory/demand${q(dealerA)}`)).data.items.length, 1);
      assert.equal((await call(1, `/inventory/demand${q(dealerA)}`)).data.items.length, 1);
      assert.deepEqual((await call(2, `/inventory/demand${q(dealerA)}`)).data.items, []);
      assert.deepEqual((await call(3, `/inventory/demand${q(dealerB)}`)).data.items, []);

      const managerCohort = await call(0, cohort(dealerA));
      assert.equal(managerCohort.status, 200, JSON.stringify(managerCohort.data));
      assert.equal(managerCohort.data.summary.messages, 1);
      assert.equal((await call(1, cohort(dealerA))).data.summary.messages, 1);
      assert.equal((await call(2, cohort(dealerA))).data.summary.messages, 0);
      assert.equal((await call(3, cohort(dealerB))).data.summary.messages, 1);
      assert.equal((await call(0, cohort(dealerB))).status, 403);
      assert.equal((await call(5, cohort(dealerA))).status, 403);
      assert.equal((await call(2, `${cohort(dealerA)}&assignedUserId=${advisorA}`)).status, 403);
      assert.equal((await call(0, `${cohort(dealerA)}&assignedUserId=${advisorB}`)).status, 400);

      assert.equal(
        (
          await call(1, `/conversations/${conversationA}${q(dealerA)}`, "PATCH", {
            assignedUserId: unassignedA,
          })
        ).status,
        403,
      );
      assert.equal(
        (
          await call(3, `/conversations/${conversationA}${q(dealerA)}`, "PATCH", {
            assignedUserId: unassignedA,
          })
        ).status,
        403,
      );
      assert.equal(
        (
          await call(0, `/conversations/${conversationB}${q(dealerB)}`, "PATCH", {
            assignedUserId: advisorB,
          })
        ).status,
        403,
      );
      assert.equal(
        (
          await call(0, `/conversations/${conversationA}${q(dealerA)}`, "PATCH", {
            assignedUserId: advisorB,
          })
        ).status,
        400,
      );
      const reassigned = await call(0, `/conversations/${conversationA}${q(dealerA)}`, "PATCH", {
        assignedUserId: unassignedA,
      });
      assert.equal(reassigned.status, 200, JSON.stringify(reassigned.data));
      assert.deepEqual(
        (await call(1, `/conversations${q(dealerA)}&conversationId=${conversationA}`)).data
          .conversations,
        [],
      );
      assert.deepEqual(
        (
          await call(2, `/conversations${q(dealerA)}&conversationId=${conversationA}`)
        ).data.conversations.map((row: any) => row.id),
        [conversationA],
      );
    } finally {
      if (server)
        await new Promise<void>((resolve, reject) =>
          server!.close((error) => (error ? reject(error) : resolve())),
        );
      await owner.query("DELETE FROM public.tenants WHERE dealer_id IN ($1,$2)", [
        dealerA,
        dealerB,
      ]);
      await owner.query("DELETE FROM public.app_sessions WHERE token_hash=ANY($1::text[])", [
        hashes,
      ]);
      await owner.query("DELETE FROM public.app_users WHERE id=ANY($1::uuid[])", [
        users.slice(0, 5),
      ]);
      await owner.end();
      await runtime.end();
    }
  },
);
