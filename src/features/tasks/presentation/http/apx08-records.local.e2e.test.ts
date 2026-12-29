import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import { Pool } from "pg";
import { createIdentityRouter } from "@/features/identity/presentation/http/identity.routes";
import { localMetaPool } from "@/features/reports/presentation/http/meta-signals.local.fixture";
import { createRecordsFixture, removeRecordsFixture } from "./apx08-records.local.fixture";

test(
  "APX08 links contacts, opportunities and tasks with permanent QA identities and runtime RLS",
  { skip: process.env.APX08_E2E !== "1" },
  async () => {
    const owner = localMetaPool();
    const url = new URL(process.env.DATABASE_RUNTIME_URL ?? "");
    assert.ok(
      ["postgres", "127.0.0.1", "localhost"].includes(url.hostname) &&
        url.pathname === "/bdc_os_local",
    );
    const runtime = new Pool({ connectionString: url.toString() });
    const fixture = await createRecordsFixture(owner);
    const before = (
      await owner.query(
        "SELECT u.id,u.password_hash,m.tenant_id,m.role FROM public.app_users u JOIN public.user_tenant_memberships m ON m.user_id=u.id WHERE u.id=ANY($1::uuid[]) ORDER BY u.id",
        [fixture.users],
      )
    ).rows;
    const app = express();
    app.use(express.json());
    app.use("/auth", createIdentityRouter(runtime, { production: false }));
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/auth`;
    const call = async (path: string, actor = 0, body?: object) => {
      const response = await fetch(base + path, {
        method: body ? "PATCH" : "GET",
        headers: {
          cookie: `bdc_os_session=${fixture.tokens[actor]}`,
          "content-type": "application/json",
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return { status: response.status, data: (await response.json()) as any };
    };
    const query = (values: Record<string, string> = {}) =>
      "?" + new URLSearchParams({ dealerId: fixture.dealers[0]!, ...values });
    try {
      const contacts = await call(`/contacts/${fixture.contacts[0]}${query()}`, 1);
      assert.equal(contacts.status, 200);
      assert.equal(contacts.data.contact.id, fixture.contacts[0]);
      const opportunity = await call(
        "/opportunities" + query({ opportunityId: fixture.opportunities[0]! }),
        1,
      );
      assert.equal(opportunity.status, 200);
      assert.deepEqual(
        opportunity.data.opportunities.map((row: any) => row.id),
        [fixture.opportunities[0]],
      );
      const linked = await call("/opportunities" + query({ contactId: fixture.contacts[0]! }));
      assert.equal(linked.data.opportunities.length, 3);
      assert.equal(
        (await call("/opportunities" + query({ opportunityId: fixture.opportunities[1]! }), 1)).data
          .opportunities.length,
        0,
      );
      const tasks = await call(
        "/tasks" + query({ contactId: fixture.contacts[0]!, status: "all" }),
      );
      assert.equal(tasks.status, 200);
      assert.equal(tasks.data.tasks.length, 3);
      assert.equal(
        (await call("/tasks" + query({ contactId: fixture.contacts[0]! }), 1)).data.tasks.length,
        2,
      );
      const own = await call("/tasks" + query({ opportunityId: fixture.opportunities[0]! }), 1);
      assert.deepEqual(
        own.data.tasks.map((row: any) => row.id),
        [fixture.tasks[0]],
      );
      assert.equal(
        (await call("/tasks" + query({ opportunityId: fixture.opportunities[1]! }), 1)).data.tasks
          .length,
        0,
      );
      for (const resource of ["/tasks", "/opportunities"]) {
        assert.equal((await call(resource + query({ contactId: "bad" }))).status, 400);
        assert.equal((await call(resource + query({ opportunityId: "bad" }))).status, 400);
        assert.equal(
          (await call(resource + query({ dealerId: fixture.dealers[1]! }), 1)).status,
          403,
        );
        assert.equal(
          (await call(resource + query({ contactId: fixture.contacts[1]! }), 1)).data[
            resource.slice(1)
          ].length,
          0,
        );
      }
      assert.equal(
        (await call(`/tasks/${fixture.tasks[1]}${query()}`, 1, { status: "completed" })).status,
        404,
      );
      assert.equal(
        (await call(`/tasks/${fixture.tasks[3]}${query()}`, 1, { status: "completed" })).status,
        404,
      );
      const completed = await call(`/tasks/${fixture.tasks[0]}${query()}`, 1, {
        status: "completed",
      });
      assert.equal(completed.status, 200);
      assert.ok(completed.data.task.completedAt);
      assert.equal(
        (
          await call(
            "/tasks" + query({ opportunityId: fixture.opportunities[0]!, status: "open" }),
            1,
          )
        ).data.tasks.length,
        0,
      );
      assert.equal(
        (
          await call(
            "/tasks" + query({ opportunityId: fixture.opportunities[0]!, status: "completed" }),
            1,
          )
        ).data.tasks.length,
        1,
      );
      const changed = await call(`/opportunities/${fixture.opportunities[0]}${query()}`, 1, {
        nextAction: "Confirmar APX08",
        nextActionAt: "2026-12-30",
      });
      assert.equal(changed.status, 200);
      const history = await call(
        `/opportunities/${fixture.opportunities[0]}/activity${query()}`,
        1,
      );
      assert.ok(
        history.data.activity.some((entry: any) => entry.summary.includes("próxima acción")),
      );
      const notesPath = `/opportunities/${fixture.opportunities[0]}${query()}`;
      for (const notes of [123, "x".repeat(2001)])
        assert.equal((await call(notesPath, 1, { notes })).status, 400);
      const notesOnly = await call(notesPath, 1, { notes: "  Notas del asesor APX08  " });
      assert.equal(notesOnly.status, 200);
      assert.equal(notesOnly.data.opportunity.notes, "Notas del asesor APX08");
      const batch = await call(notesPath, 0, {
        stage: "closing",
        notes: "Notas del gestor APX08",
        nextAction: "Revisar oferta",
      });
      assert.equal(batch.status, 200);
      assert.equal(batch.data.opportunity.stage, "closing");
      const reloaded = await call(
        "/opportunities" + query({ opportunityId: fixture.opportunities[0]! }),
        1,
      );
      assert.equal(reloaded.data.opportunities[0].notes, "Notas del gestor APX08");
      const audits = await call(`/opportunities/${fixture.opportunities[0]}/activity${query()}`, 1);
      assert.ok(
        audits.data.activity.some((entry: any) => entry.action === "opportunity.notes_updated"),
      );
      assert.ok(
        audits.data.activity.some(
          (entry: any) =>
            entry.action === "opportunity.updated" &&
            entry.summary.includes("etapa, próxima acción, notas"),
        ),
      );
      assert.equal(
        (
          await call(`/opportunities/${fixture.opportunities[1]}${query()}`, 1, {
            notes: "No autorizado",
          })
        ).status,
        404,
      );
      assert.equal((await call(notesPath, 1, { assignedUserId: fixture.users[0] })).status, 403);
      assert.equal((await call(notesPath, 1, { notes: null })).data.opportunity.notes, null);
      await owner.query("UPDATE public.opportunities SET archived_at=now() WHERE id=$1", [
        fixture.opportunities[0],
      ]);
      assert.equal(
        (await call("/opportunities" + query({ opportunityId: fixture.opportunities[0]! }), 1)).data
          .opportunities.length,
        0,
      );
      assert.equal(
        (
          await call(
            "/opportunities" +
              query({ opportunityId: fixture.opportunities[0]!, includeArchived: "true" }),
            1,
          )
        ).data.opportunities.length,
        1,
      );
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      try {
        await removeRecordsFixture(owner, fixture);
        const after = (
          await owner.query(
            "SELECT u.id,u.password_hash,m.tenant_id,m.role FROM public.app_users u JOIN public.user_tenant_memberships m ON m.user_id=u.id WHERE u.id=ANY($1::uuid[]) ORDER BY u.id",
            [fixture.users],
          )
        ).rows;
        assert.deepEqual(
          after,
          before,
          "Permanent QA identities, passwords and single membership must remain unchanged",
        );
      } finally {
        await owner.end();
        await runtime.end();
      }
    }
  },
);
