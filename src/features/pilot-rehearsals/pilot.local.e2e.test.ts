import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import express from "express";
import { Pool } from "pg";
import { createNotificationsRouter } from "@/features/notifications/presentation/http/notifications.routes";
import { ensureNotificationsTable } from "@/features/notifications/infrastructure/persistence/postgres/notifications.migration";
import { createPilotRehearsalRouter } from "./pilot-routes";
import { ensurePilotRehearsals } from "./pilot-migration";
import { ensureRuntimeRolePrivileges } from "@/infrastructure/database/runtime-role.migration";
import { withTenant } from "@/features/identity/infrastructure/persistence/postgres/tenant-transaction";
import { createContactsRouter } from "@/features/contacts/presentation/http/contacts.routes";
import { createOpportunitiesRouter } from "@/features/opportunities/presentation/http/opportunities.routes";
import { createAppointmentsRouter } from "@/features/appointments/presentation/http/appointments.routes";

test(
  "APX-P01 local dossier validates the native QA journey, drift and guarded return",
  {
    skip: process.env.PILOT_LOCAL_E2E !== "1",
  },
  async (t) => {
    const url = new URL(process.env.DATABASE_URL ?? "");
    if (
      !/^\/po_m02_qa_p01_checks_[a-z0-9_]+$/.test(url.pathname) ||
      !["postgres", "localhost", "127.0.0.1"].includes(url.hostname) ||
      process.env.PGSSL !== "false" ||
      process.env.NODE_ENV !== "development"
    )
      throw new Error("Pilot tests require their own isolated local database");
    const owner = new Pool({ connectionString: url.toString() });
    const runtime = new Pool({ connectionString: url.toString(), options: "-c role=bdc" });
    const sourceUrl = new URL(url);
    sourceUrl.pathname = "/bdc_os_local";
    const source = new Pool({ connectionString: sourceUrl.toString() });
    const dealer = "240cfecd-e850-47e6-b426-c15910375bb9";
    const foreign = randomUUID();
    let server: ReturnType<express.Application["listen"]> | undefined;
    try {
      const identities = (
        await source.query(
          `SELECT id::text,email,display_name,account_type FROM public.app_users
      WHERE status='active' AND (email=ANY($1::text[]) OR account_type='admin') ORDER BY created_at`,
          [["qa.meta.gestor@hgs.test", "qa.meta.asesor@hgs.test"]],
        )
      ).rows;
      const users = {
        admin: identities.find((u) => u.account_type === "admin"),
        manager: identities.find((u) => u.email === "qa.meta.gestor@hgs.test"),
        advisor: identities.find((u) => u.email === "qa.meta.asesor@hgs.test"),
      };
      assert.ok(users.admin && users.manager && users.advisor);
      await ensureNotificationsTable(owner);
      await ensurePilotRehearsals(owner);
      await ensurePilotRehearsals(owner);
      await ensureRuntimeRolePrivileges(owner);
      const tokens: Record<string, string> = {};
      for (const [role, user] of Object.entries(users)) {
        await owner.query(
          "INSERT INTO public.app_users(id,email,display_name,account_type,status) VALUES ($1,$2,$3,$4,'active')",
          [user.id, user.email, user.display_name, user.account_type],
        );
        tokens[role] = randomBytes(32).toString("base64url");
        await owner.query(
          "INSERT INTO public.app_sessions(user_id,token_hash,expires_at) VALUES ($1,$2,now()+interval '30 minutes')",
          [user.id, createHash("sha256").update(tokens[role]!).digest("hex")],
        );
      }
      for (const id of [dealer, foreign])
        await owner.query(
          "INSERT INTO public.tenants(dealer_id,dealer_name,timezone,policy_version,status) VALUES ($1,'APX-P01 QA aislado','America/New_York','shared_dealer_v1','active')",
          [id],
        );
      await owner.query(
        "INSERT INTO public.user_tenant_memberships(user_id,tenant_id,role) VALUES ($1,$3,'manager'),($2,$3,'advisor')",
        [users.manager.id, users.advisor.id, dealer],
      );
      await owner.query(
        "INSERT INTO public.commercial_signal_routes(tenant_id,channel,selected_emitter,delivery_enabled,version,changed_by) VALUES ($1,'whatsapp','ghl',false,1,$2)",
        [dealer, users.admin.id],
      );
      const originalRoutes = (
        await owner.query(
          "SELECT to_jsonb(r) AS data FROM public.commercial_signal_routes r ORDER BY tenant_id,channel",
        )
      ).rows;
      const app = express();
      app.use(express.json());
      app.use("/auth", createNotificationsRouter(runtime));
      app.use("/auth", createPilotRehearsalRouter(runtime));
      app.use("/auth", createContactsRouter(runtime));
      app.use("/auth", createOpportunitiesRouter(runtime));
      app.use("/auth", createAppointmentsRouter(runtime));
      server = app.listen(0, "127.0.0.1");
      await new Promise<void>((resolve) => server!.once("listening", resolve));
      const port = (server.address() as { port: number }).port;
      const http = async (path: string, method = "GET", body?: unknown, role = "admin") => {
        const response = await fetch(`http://127.0.0.1:${port}/auth${path}`, {
          method,
          headers: {
            ...(tokens[role] ? { cookie: `bdc_os_session=${tokens[role]}` } : {}),
            ...(body ? { "content-type": "application/json" } : {}),
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
        return { status: response.status, body: (await response.json()) as any };
      };
      const request = (
        path = "",
        method = "GET",
        body?: unknown,
        role = "admin",
        tenant = dealer,
      ) => http(`/dealer/pilot-rehearsals${path}?dealerId=${tenant}`, method, body, role);
      const prepare = (key = "qa-p01-isolated") =>
        request("/prepare", "POST", {
          caseKey: key,
          title: "APX-P01 QA-018 · ensayo aislado",
          confirm: true,
        });
      let id = "";
      const detail = async (run = id) => (await request(`/${run}`)).body;
      const record = (
        data: any,
        action = "verify",
        note = "Conciliación QA local con evidencia revisada y sin proveedores.",
      ) =>
        request(`/${data.id}/${action}`, "POST", {
          expectedVersion: data.version,
          expectedFingerprint: data.fingerprint,
          note,
          confirm: true,
        });
      const count = async (table: string) =>
        Number((await owner.query(`SELECT count(*) AS n FROM public.${table}`)).rows[0].n);

      await t.test(
        "Notifications remain private to each of the three recipients, including the global administrator",
        async () => {
          const ids: Record<string, string> = {};
          for (const [role, user] of Object.entries(users)) {
            ids[role] = (
              await owner.query(
                "INSERT INTO public.crm_notifications(tenant_id,recipient_user_id,title,body,automation_reference_id) VALUES($1,$2,'Aviso QA privado','Texto original', $3) RETURNING id::text",
                [dealer, user.id, "qa-notifications:" + role],
              )
            ).rows[0].id;
          }
          const foreignNotice = (
            await owner.query(
              "INSERT INTO public.crm_notifications(tenant_id,recipient_user_id,title,body,automation_reference_id) VALUES($1,$2,'Otro dealer','Conservar aislamiento','qa-notifications:foreign') RETURNING id::text",
              [foreign, users.manager.id],
            )
          ).rows[0].id;
          assert.equal((await http("/notifications", "GET", undefined, "none")).status, 401);
          for (const role of ["admin", "manager", "advisor"]) {
            const list = await http("/notifications", "GET", undefined, role);
            assert.equal(list.status, 200);
            assert.deepEqual(
              list.body.notifications.map((row: any) => row.id),
              [ids[role]],
            );
            const other = ids[role === "admin" ? "manager" : "admin"];
            assert.equal(
              (
                await http(
                  `/notifications/${other}/read?dealerId=${dealer}`,
                  "PATCH",
                  undefined,
                  role,
                )
              ).status,
              404,
            );
            assert.equal(
              (
                await http(
                  `/notifications/${ids[role]}/read?dealerId=${foreign}`,
                  "PATCH",
                  undefined,
                  role,
                )
              ).status,
              role === "admin" ? 404 : 403,
            );
            assert.equal(
              (
                await http(
                  `/notifications/${ids[role]}/read?dealerId=${dealer}`,
                  "PATCH",
                  undefined,
                  role,
                )
              ).status,
              200,
            );
            const first = (await http("/notifications", "GET", undefined, role)).body
              .notifications[0].readAt;
            await http(
              `/notifications/${ids[role]}/read?dealerId=${dealer}`,
              "PATCH",
              undefined,
              role,
            );
            assert.equal(
              (await http("/notifications", "GET", undefined, role)).body.notifications[0].readAt,
              first,
            );
          }
          assert.equal(
            (
              await owner.query("SELECT read_at FROM public.crm_notifications WHERE id=$1", [
                foreignNotice,
              ])
            ).rows[0].read_at,
            null,
          );
        },
      );
      await t.test(
        "Only global admin writes in local mode; manager is read-only; advisor, foreign dealer and anonymous are denied",
        async () => {
          assert.equal((await request("", "GET", undefined, "none")).status, 401);
          assert.equal((await request("", "GET", undefined, "advisor")).status, 403);
          assert.equal((await request("", "GET", undefined, "manager", foreign)).status, 403);
          assert.equal((await request("", "GET", undefined, "manager")).body.canManage, false);
          for (const path of ["/prepare", `/${randomUUID()}/verify`, `/${randomUUID()}/return`])
            assert.equal((await request(path, "POST", {}, "manager")).status, 403);
          process.env.NODE_ENV = "production";
          try {
            assert.equal((await prepare()).status, 403);
            assert.equal((await request()).body.canManage, false);
          } finally {
            process.env.NODE_ENV = "development";
          }
          assert.equal(await count("pilot_qa_runs"), 0);
        },
      );
      await t.test(
        "Preparation requires explicit QA identity and is concurrent/idempotent without duplicates or changing routes",
        async () => {
          assert.equal(
            (
              await request("/prepare", "POST", {
                caseKey: "qa-p01-invalid",
                title: "APX-P01 QA",
                confirm: false,
              })
            ).status,
            400,
          );
          assert.equal(
            (
              await request("/prepare", "POST", {
                caseKey: "real",
                title: "Real pilot",
                confirm: true,
              })
            ).status,
            400,
          );
          const results = await Promise.all([prepare(), prepare(), prepare()]);
          assert.ok(
            results.every((result) => result.status === 200),
            JSON.stringify(results),
          );
          assert.equal(new Set(results.map((result) => result.body.id)).size, 1);
          id = results[0]!.body.id;
          assert.equal(await count("contacts"), 1);
          assert.equal(await count("pilot_qa_records"), 20);
          assert.equal(await count("messages"), 3);
          assert.equal(await count("inventory_units"), 2);
          assert.equal(await count("pilot_qa_events"), 1);
          assert.deepEqual(
            (
              await owner.query(
                "SELECT to_jsonb(r) AS data FROM public.commercial_signal_routes r ORDER BY tenant_id,channel",
              )
            ).rows,
            originalRoutes,
          );
        },
      );
      await t.test(
        "The dossier links ad B, the same buyer, qualification, arrival-only and alternative QA sale without production approval",
        async () => {
          const data = await detail();
          assert.equal(data.matched, true);
          assert.equal(data.productionReady, false);
          assert.equal(data.realReturnProven, false);
          assert.equal(data.realBlockers.length, 4);
          assert.equal(data.comparisons.length, 20);
          assert.ok(data.comparisons.every((row: any) => row.matches));
          assert.notEqual(data.refs.advertisedVin, data.refs.alternativeVin);
          assert.equal(data.safety.outboundMessages, 0);
          assert.equal(data.safety.providerReceipts, 0);
          assert.equal(data.safety.signals, 1);
          assert.equal((await request(`/${id}`, "GET", undefined, "manager")).status, 200);
          assert.equal((await request(`/${id}`, "GET", undefined, "admin", foreign)).status, 404);
          assert.equal((await request(`/${id}`, "GET", undefined, "advisor")).status, 403);
          assert.equal((await record(data, "return")).status, 409);
        },
      );
      await t.test(
        "Assigned advisor can read the native contact and qualification and replay the reviewed QA decision",
        async () => {
          const data = await detail();
          const contact = await http(
            `/contacts/${data.refs.contact}?dealerId=${dealer}`,
            "GET",
            undefined,
            "advisor",
          );
          assert.equal(contact.status, 200);
          const qualification = await http(
            `/conversations/${data.refs.conversation}/commercial-qualification?dealerId=${dealer}`,
            "GET",
            undefined,
            "advisor",
          );
          assert.equal(qualification.status, 200);
          assert.equal(qualification.body.qualification.sourceMessageId, data.refs.messageB);
          const saved = await http(
            `/conversations/${data.refs.conversation}/commercial-qualification?dealerId=${dealer}`,
            "PATCH",
            {
              sourceMessageId: data.refs.messageB,
              specificRequest: "Alternativa QA al anuncio B y visita",
              purchaseWindow: "this_month",
              intentConfirmed: true,
              bdcReviewed: true,
            },
            "advisor",
          );
          assert.equal(saved.status, 200, JSON.stringify(saved.body));
          assert.equal(saved.body.replayed, true);
          assert.equal((await detail()).matched, true);
          assert.equal(await count("commercial_qualification_history"), 1);
        },
      );
      await t.test(
        "A changed native record invalidates old evidence; a failed review records differences without overwriting the record",
        async () => {
          const before = await detail();
          const contact = before.comparisons.find((row: any) => row.kind === "contact").snapshot;
          await owner.query(
            "UPDATE public.contacts SET display_name='Cambio manual QA conservado' WHERE id=$1",
            [before.refs.contact],
          );
          assert.equal((await record(before)).status, 409);
          const changed = await detail();
          assert.equal(changed.matched, false);
          assert.ok(changed.safety.automationEvents >= 1);
          const review = await record(changed);
          assert.equal(review.status, 200);
          assert.equal(review.body.state, "needs_review");
          assert.equal(
            (
              await owner.query("SELECT display_name FROM public.contacts WHERE id=$1", [
                before.refs.contact,
              ])
            ).rows[0].display_name,
            "Cambio manual QA conservado",
          );
          assert.equal((await record(await detail(), "return")).status, 409);
          await owner.query("UPDATE public.contacts SET display_name=$2 WHERE id=$1", [
            before.refs.contact,
            contact.display_name,
          ]);
          // Only this disposable test database: retire the events created by its deliberate native edits.
          await owner.query(
            "DELETE FROM public.automation_event_outbox WHERE tenant_id=$1 AND entity_id=$2",
            [dealer, before.refs.contact],
          );
          const good = await record(await detail());
          assert.equal(good.status, 200);
          assert.equal(good.body.state, "verified");
          assert.equal((await record(changed)).status, 409);
        },
      );
      await t.test(
        "Changed emitter selection and a claimed or uncertain signal block return until reviewed",
        async () => {
          const before = await detail();
          await owner.query(
            "UPDATE public.commercial_signal_routes SET selected_emitter='hgs_direct',version=2 WHERE tenant_id=$1",
            [dealer],
          );
          assert.equal((await record(before, "return")).status, 409);
          assert.equal((await detail()).routesMatch, false);
          await owner.query(
            "UPDATE public.commercial_signal_routes SET selected_emitter='ghl',version=1 WHERE tenant_id=$1",
            [dealer],
          );
          await owner.query(
            "UPDATE public.commercial_signal_ledger SET status='failed',delivery_error='delivery_outcome_unknown',claimed_at=now() WHERE id=$1",
            [before.refs.signal],
          );
          const pending = await detail();
          assert.equal(pending.matched, false);
          assert.equal((await record(pending, "return")).status, 409);
          await owner.query(
            "UPDATE public.commercial_signal_ledger SET status='compared',delivery_error=NULL,claimed_at=NULL WHERE id=$1",
            [before.refs.signal],
          );
          assert.equal((await detail()).matched, true);
        },
      );
      await t.test(
        "Return is concurrent/idempotent, preserves every native snapshot and does not reactivate an old emitter",
        async () => {
          const before = await detail();
          const results = await Promise.all([record(before, "return"), record(before, "return")]);
          assert.ok(results.every((result) => result.status === 200));
          assert.equal(new Set(results.map((result) => result.body.id)).size, 1);
          const after = await detail();
          assert.equal(after.state, "returned");
          assert.deepEqual(after.comparisons, before.comparisons);
          assert.deepEqual(after.safety, before.safety);
          assert.equal(after.realReturnProven, false);
          assert.equal((await record(before)).status, 409);
          assert.equal((await prepare()).body.reused, true);
          assert.equal((await detail()).state, "returned");
          assert.deepEqual(
            (
              await owner.query(
                "SELECT to_jsonb(r) AS data FROM public.commercial_signal_routes r ORDER BY tenant_id,channel",
              )
            ).rows,
            originalRoutes,
          );
        },
      );
      await t.test(
        "An injected audit failure leaves no partial closure or version change",
        async () => {
          const prepared = await prepare("qa-p01-atomic");
          assert.equal(prepared.status, 200);
          const run = prepared.body.id;
          assert.equal((await record(await detail(run))).status, 200);
          const before = await detail(run);
          await owner.query(`CREATE OR REPLACE FUNCTION public.qa_p01_reject_return() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'owned injected failure'; END $$;
        CREATE TRIGGER qa_p01_reject_return BEFORE INSERT ON public.pilot_qa_events FOR EACH ROW WHEN (NEW.action='return') EXECUTE FUNCTION public.qa_p01_reject_return();`);
          try {
            assert.equal((await record(before, "return")).status, 503);
            const after = await detail(run);
            assert.equal(after.version, before.version);
            assert.equal(after.state, "verified");
            assert.deepEqual(after.events, before.events);
          } finally {
            await owner.query(
              "DROP TRIGGER qa_p01_reject_return ON public.pilot_qa_events; DROP FUNCTION public.qa_p01_reject_return()",
            );
          }
          assert.equal((await record(await detail(run), "return")).status, 200);
        },
      );
      await t.test(
        "A native edit racing with verification cannot be certified from the old fingerprint",
        async () => {
          const prepared = await prepare("qa-p01-race");
          assert.equal(prepared.status, 200);
          const before = await detail(prepared.body.id);
          const client = await owner.connect();
          try {
            await client.query("BEGIN");
            await client.query(
              "UPDATE public.contacts SET display_name='Cambio QA concurrente' WHERE id=$1",
              [before.refs.contact],
            );
            let finished = false;
            const pending = record(before).then((result) => {
              finished = true;
              return result;
            });
            await new Promise((resolve) => setTimeout(resolve, 100));
            assert.equal(finished, false);
            await client.query("COMMIT");
            assert.equal((await pending).status, 409);
            assert.equal((await detail(prepared.body.id)).version, 1);
            // The race's owned event is not part of the next test; no application/dealer data is involved.
            await owner.query(
              "DELETE FROM public.automation_event_outbox WHERE tenant_id=$1 AND entity_id=$2",
              [dealer, before.refs.contact],
            );
          } finally {
            await client.query("ROLLBACK").catch(() => undefined);
            client.release();
          }
        },
      );
      await t.test(
        "Runtime history and original snapshots stay append-only after general grants; RLS hides the other dealer",
        async () => {
          await ensureRuntimeRolePrivileges(owner);
          for (const sql of [
            "UPDATE public.pilot_qa_records SET snapshot='{}'::jsonb",
            "DELETE FROM public.pilot_qa_records",
            "UPDATE public.pilot_qa_events SET note='changed'",
            "DELETE FROM public.pilot_qa_events",
            "UPDATE public.pilot_qa_runs SET refs='{}'::jsonb",
          ])
            await assert.rejects(withTenant(runtime, dealer, (client) => client.query(sql)));
          assert.equal(
            (
              await withTenant(runtime, foreign, (client) =>
                client.query("SELECT * FROM public.pilot_qa_runs"),
              )
            ).rowCount,
            0,
          );
          assert.equal(
            (
              await withTenant(runtime, foreign, (client) =>
                client.query("SELECT * FROM public.pilot_qa_records"),
              )
            ).rowCount,
            0,
          );
          for (const table of ["automation_event_outbox", "capi_events"])
            assert.equal(await count(table), 0);
          assert.equal(
            (
              await owner.query(
                "SELECT count(*)::int AS n FROM public.messages WHERE provider_message_id IS NOT NULL",
              )
            ).rows[0].n,
            0,
          );
        },
      );
    } finally {
      if (server)
        await new Promise<void>((resolve, reject) =>
          server!.close((error) => (error ? reject(error) : resolve())),
        );
      await Promise.all([source.end(), runtime.end(), owner.end()]);
    }
  },
);
