import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import express from "express";
import { Pool } from "pg";
import { createCaptureMigrationRouter } from "./capture-routes";
import { ensureCaptureMigrations } from "./capture-migration";
import { ensureRuntimeRolePrivileges } from "@/infrastructure/database/runtime-role.migration";
import { withTenant } from "@/features/identity/infrastructure/persistence/postgres/tenant-transaction";
import { captureQa } from "./capture-qa";

test(
  "APX-G09 local inventory, capture, consent and return with existing QA identities",
  {
    skip: process.env.CAPTURE_LOCAL_E2E !== "1",
  },
  async (t) => {
    const url = new URL(process.env.DATABASE_URL ?? "");
    if (
      !/^\/po_m02_qa_g09_checks_[a-z0-9_]+$/.test(url.pathname) ||
      !["postgres", "localhost", "127.0.0.1"].includes(url.hostname) ||
      process.env.PGSSL !== "false" ||
      process.env.NODE_ENV !== "development"
    )
      throw new Error("APX-G09 needs its own isolated local database");
    const owner = new Pool({ connectionString: url.toString() });
    const runtime = new Pool({ connectionString: url.toString(), options: "-c role=bdc" });
    const sourceUrl = new URL(url);
    sourceUrl.pathname = "/bdc_os_local";
    const source = new Pool({ connectionString: sourceUrl.toString() });
    const tenant = "240cfecd-e850-47e6-b426-c15910375bb9";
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
      const tokens: Record<string, string> = {};
      await ensureCaptureMigrations(owner);
      await ensureCaptureMigrations(owner);
      await ensureRuntimeRolePrivileges(owner);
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
      for (const id of [tenant, foreign])
        await owner.query(
          "INSERT INTO public.tenants(dealer_id,dealer_name,timezone,policy_version,status) VALUES ($1,'APX-G09 QA aislado','America/Bogota','shared_dealer_v1','active')",
          [id],
        );
      await owner.query(
        "INSERT INTO public.user_tenant_memberships(user_id,tenant_id,role) VALUES ($1,$3,'manager'),($2,$3,'advisor')",
        [users.manager.id, users.advisor.id, tenant],
      );
      const app = express();
      app.use(express.json({ limit: "128kb" }));
      app.use("/auth", createCaptureMigrationRouter(runtime));
      server = app.listen(0, "127.0.0.1");
      await new Promise<void>((resolve) => server!.once("listening", resolve));
      const port = (server.address() as { port: number }).port;
      const request = async (
        path = "",
        method = "GET",
        body?: unknown,
        role = "admin",
        dealer = tenant,
      ) => {
        const response = await fetch(
          `http://127.0.0.1:${port}/auth/dealer/capture-migrations${path}?dealerId=${dealer}`,
          {
            method,
            headers: {
              ...(tokens[role] ? { cookie: `bdc_os_session=${tokens[role]}` } : {}),
              ...(body ? { "content-type": "application/json" } : {}),
            },
            ...(body ? { body: JSON.stringify(body) } : {}),
          },
        );
        return { status: response.status, body: (await response.json()) as any };
      };
      const bundle = captureQa(tenant, "qa-g09-isolated");
      let batch = "";
      const details = () => request(`/${batch}`);
      const capture = (
        id: string,
        pageId: string | null = "page-vehicle",
        formId = "form-vehicle",
      ) => ({
        requestId: id,
        formId,
        pageId,
        values: {
          full_name: "Comprador de prueba",
          email_address: `${id}@example.test`,
          vehicle_interest: "Alternativa QA",
        },
        processingAccepted: true,
        marketingAccepted: false,
      });
      const rehearse = (input: unknown, expectedVersion = 0) =>
        request(`/${batch}/rehearse`, "POST", { capture: input, expectedVersion, confirm: true });
      const select = (
        action: "prepare" | "return",
        expectedVersion: number,
        note = "Ensayo QA local con consentimiento y sin publicaciones.",
      ) => request(`/${batch}/${action}`, "POST", { expectedVersion, note, confirm: true });
      const rows = async (table: string) =>
        Number((await owner.query(`SELECT count(*) AS n FROM public.${table}`)).rows[0].n);

      await t.test(
        "Manager reads one dealer, global admin operates, advisor and anonymous access are denied",
        async () => {
          assert.equal((await request("", "GET", undefined, "none")).status, 401);
          assert.equal((await request("", "GET", undefined, "advisor")).status, 403);
          const manager = await request("", "GET", undefined, "manager");
          assert.equal(manager.status, 200);
          assert.equal(manager.body.canManage, false);
          assert.equal((await request("", "GET", undefined, "manager", foreign)).status, 403);
          for (const path of [
            "/preview",
            "/register",
            `/${randomUUID()}/rehearse`,
            `/${randomUUID()}/prepare`,
            `/${randomUUID()}/return`,
          ])
            assert.equal((await request(path, "POST", {}, "manager")).status, 403);
          assert.equal(await rows("ghl_capture_batches"), 0);
        },
      );
      await t.test(
        "Preview rejects lost consent and unsafe input; immutable registration is idempotent",
        async () => {
          const changed = structuredClone(bundle);
          changed.assets[0]!.consent!.alternativeProcessingText = "Changed purpose";
          const preview = (await request("/preview", "POST", { bundle })).body;
          assert.equal(preview.canRegister, true);
          assert.equal(
            (
              await request("/register", "POST", {
                bundle,
                checksum: preview.checksum,
                confirm: false,
              })
            ).status,
            400,
          );
          const blocked = (await request("/preview", "POST", { bundle: changed })).body;
          assert.equal(blocked.canRegister, false);
          assert.equal(
            (
              await request("/register", "POST", {
                bundle: changed,
                checksum: blocked.checksum,
                confirm: true,
              })
            ).status,
            409,
          );
          const registered = await request("/register", "POST", {
            bundle,
            checksum: preview.checksum,
            confirm: true,
          });
          assert.equal(registered.status, 200);
          batch = registered.body.id;
          const repeated = await request("/register", "POST", {
            bundle,
            checksum: preview.checksum,
            confirm: true,
          });
          assert.equal(repeated.body.id, batch);
          assert.equal(repeated.body.reused, true);
          changed.assets[0]!.consent!.alternativeProcessingText =
            bundle.assets[0]!.consent!.processingText;
          changed.locationName = "Different inventory";
          const conflict = (await request("/preview", "POST", { bundle: changed })).body;
          assert.equal(conflict.canRegister, false);
          assert.equal(await rows("ghl_capture_batches"), 1);
          assert.equal(
            (await request(`/${batch}`, "GET", undefined, "admin", foreign)).status,
            404,
          );
          assert.equal((await request(`/${batch}`, "GET", undefined, "manager")).status, 200);
        },
      );
      await t.test(
        "Preparation needs coverage of every active form and page; refused treatment makes no writes",
        async () => {
          assert.equal((await select("prepare", 0)).status, 409);
          assert.equal(
            (await rehearse({ ...capture("qa-refused"), processingAccepted: false })).status,
            400,
          );
          assert.equal(await rows("contacts"), 0);
          assert.equal(await rows("ghl_capture_submissions"), 0);
          assert.equal((await rehearse(capture("qa-standalone", null))).status, 200);
          assert.deepEqual((await details()).body.missingAssets.sort(), [
            "form-visit",
            "page-vehicle",
          ]);
        },
      );
      await t.test(
        "Concurrent repeats preserve a single contact and record; changed consent cannot reuse its ID",
        async () => {
          const results = await Promise.all(
            Array.from({ length: 5 }, () => rehearse(capture("qa-page"))),
          );
          for (const result of results) assert.equal(result.status, 200);
          assert.equal(new Set(results.map((r) => r.body.id)).size, 1);
          assert.equal(new Set(results.map((r) => r.body.contactId)).size, 1);
          assert.equal(results.filter((r) => !r.body.reused).length, 1);
          assert.equal(
            (await rehearse({ ...capture("qa-page"), marketingAccepted: true })).status,
            409,
          );
          assert.equal(await rows("contacts"), 2);
          assert.equal((await select("prepare", 0)).status, 409);
          assert.equal((await rehearse(capture("qa-visit", null, "form-visit"))).status, 200);
          const data = (await details()).body;
          assert.deepEqual(data.missingAssets, []);
          const record = data.captures.find((r: any) => r.requestId === "qa-page");
          assert.equal(record.normalized.consent.marketingAccepted, false);
          assert.equal(record.normalized.sourcePageId, "page-vehicle");
          assert.deepEqual(record.comparison, {
            fieldsMatch: true,
            consentMatch: true,
            originMatch: true,
          });
          assert.equal(record.original.vehicle_interest, record.normalized.fields.interest);
        },
      );
      await t.test(
        "Preparation and return are versioned, audited, preserve contacts and never enable delivery",
        async () => {
          const before = (
            await owner.query(
              "SELECT id,display_name,email,consent_state FROM public.contacts ORDER BY id",
            )
          ).rows;
          const prepared = await select("prepare", 0);
          assert.equal(prepared.status, 200);
          assert.equal(prepared.body.version, 1);
          assert.equal(prepared.body.deliveryEnabled, false);
          assert.equal((await select("prepare", 0)).body.reused, true);
          assert.equal((await select("return", 0)).status, 409);
          assert.equal((await rehearse(capture("qa-stale"), 0)).status, 409);
          const repeated = await rehearse(capture("qa-page"), 0);
          assert.equal(repeated.body.reused, true);
          const returned = await Promise.all([select("return", 1), select("return", 1)]);
          assert.ok(returned.every((r) => r.status === 200));
          assert.equal(new Set(returned.map((r) => r.body.id)).size, 1);
          assert.equal((await details()).body.owner, "ghl");
          assert.equal((await details()).body.version, 2);
          assert.deepEqual(
            (
              await owner.query(
                "SELECT id,display_name,email,consent_state FROM public.contacts ORDER BY id",
              )
            ).rows,
            before,
          );
          assert.ok(before.every((r) => r.consent_state === "unknown"));
          assert.equal(await rows("ghl_capture_history"), 2);
        },
      );
      await t.test(
        "Old return cannot overwrite a later selection, and a failed audit insert rolls back atomically",
        async () => {
          assert.equal(
            (await select("prepare", 2, "Segunda preparación local para comprobar concurrencia."))
              .status,
            200,
          );
          assert.equal((await select("return", 1)).status, 409);
          await owner.query(`CREATE OR REPLACE FUNCTION public.qa_g09_reject_history() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'owned injected failure'; END $$;
        CREATE TRIGGER qa_g09_reject_history BEFORE INSERT ON public.ghl_capture_history FOR EACH ROW EXECUTE FUNCTION public.qa_g09_reject_history();`);
          try {
            assert.equal((await select("return", 3)).status, 503);
            assert.equal((await details()).body.version, 3);
            assert.equal((await details()).body.owner, "qa_alternative");
          } finally {
            await owner.query(
              "DROP TRIGGER qa_g09_reject_history ON public.ghl_capture_history; DROP FUNCTION public.qa_g09_reject_history()",
            );
          }
          assert.equal((await select("return", 3)).status, 200);
        },
      );
      await t.test(
        "History and captured consent are append-only; runtime cannot rewrite inventory or enable delivery",
        async () => {
          for (const statement of [
            "UPDATE public.ghl_capture_submissions SET normalized='{}'::jsonb",
            "DELETE FROM public.ghl_capture_submissions",
            "UPDATE public.ghl_capture_history SET note='changed'",
            "DELETE FROM public.ghl_capture_history",
            "UPDATE public.ghl_capture_batches SET bundle='{}'::jsonb",
            "UPDATE public.ghl_capture_batches SET delivery_enabled=true",
          ])
            await assert.rejects(withTenant(runtime, tenant, (client) => client.query(statement)));
          assert.equal(
            (
              await withTenant(runtime, foreign, (client) =>
                client.query("SELECT * FROM public.ghl_capture_batches"),
              )
            ).rowCount,
            0,
          );
          assert.equal(
            (
              await withTenant(runtime, foreign, (client) =>
                client.query("SELECT * FROM public.ghl_capture_submissions"),
              )
            ).rowCount,
            0,
          );
        },
      );
      await t.test(
        "No automation, conversations, CAPI delivery or reminders; manager receives one notice per change",
        async () => {
          for (const table of [
            "automation_event_outbox",
            "conversations",
            "messages",
            "capi_events",
            "commercial_signal_ledger",
            "appointments",
          ])
            assert.equal(await rows(table), 0, table);
          const notifications = (
            await owner.query("SELECT recipient_user_id FROM public.crm_notifications")
          ).rows;
          assert.equal(notifications.length, 5);
          assert.ok(notifications.every((row) => row.recipient_user_id === users.manager.id));
          assert.equal((await details()).body.deliveryEnabled, false);
          assert.equal(await rows("contacts"), 3);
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
