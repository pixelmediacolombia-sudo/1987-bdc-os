import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import { Pool } from "pg";
import { createIdentityRouter } from "./identity.routes";

test(
  "one dealer per QA identity is enforced by PostgreSQL and invitation HTTP routes",
  {
    skip: process.env.SINGLE_DEALER_E2E !== "1",
  },
  async () => {
    for (const variable of ["DATABASE_URL", "DATABASE_MIGRATION_URL"]) {
      const url = new URL(process.env[variable] ?? "");
      assert.ok(
        ["postgres", "localhost", "127.0.0.1"].includes(url.hostname) &&
          url.pathname === "/bdc_os_local",
      );
    }
    const owner = new Pool({ connectionString: process.env.DATABASE_MIGRATION_URL });
    const runtime = new Pool({ connectionString: process.env.DATABASE_URL });
    const qa = (
      await owner.query<{
        id: string;
        email: string;
        password_hash: string;
        tenant_id: string;
        role: string;
      }>(
        `SELECT u.id::text,u.email,u.password_hash,m.tenant_id::text,m.role
       FROM public.app_users u JOIN public.user_tenant_memberships m ON m.user_id=u.id
      WHERE u.email=ANY($1::text[]) ORDER BY u.email`,
        [["qa.meta.gestor@hgs.test", "qa.meta.asesor@hgs.test"]],
      )
    ).rows;
    assert.equal(qa.length, 2);
    const admin = (
      await owner.query<{ id: string }>(
        "SELECT id::text FROM public.app_users WHERE account_type='admin' AND status='active'",
      )
    ).rows[0]!;
    assert.ok(admin);
    const tokens = [randomBytes(32).toString("base64url"), randomBytes(32).toString("base64url")];
    const digest = (token: string) => createHash("sha256").update(token).digest("hex");
    const dealer = randomUUID();
    const app = express();
    app.use(express.json());
    let mailCount = 0;
    app.use(
      "/auth",
      createIdentityRouter(runtime, {
        production: false,
        publicAppUrl: "http://localhost:4173",
        invitationMailer: {
          send: async () => {
            mailCount++;
          },
        },
      }),
    );
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as { port: number }).port;
    const call = async (path: string, body?: object, token = tokens[0]) => {
      const result = await fetch(`http://127.0.0.1:${port}/auth${path}`, {
        method: body ? "POST" : "GET",
        headers: { "content-type": "application/json", cookie: `bdc_os_session=${token}` },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return { status: result.status, body: (await result.json()) as any };
    };
    try {
      await owner.query(
        "INSERT INTO public.tenants(dealer_id,dealer_name,timezone,policy_version,status) VALUES($1,'Single dealer QA temporal','America/Bogota','shared_dealer_v1','active')",
        [dealer],
      );
      for (const [i, user] of [admin, qa[0]!].entries())
        await owner.query(
          "INSERT INTO public.app_sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '10 minutes')",
          [user.id, digest(tokens[i]!)],
        );
      for (const user of qa) {
        for (const role of ["manager", "advisor"]) {
          await assert.rejects(
            owner.query(
              "INSERT INTO public.user_tenant_memberships(user_id,tenant_id,role) VALUES($1,$2,$3)",
              [user.id, dealer, role],
            ),
            (error: any) =>
              error.code === "23505" &&
              error.constraint === "user_tenant_memberships_single_dealer_uq",
          );
        }
        const invite = await call(`/admin/dealers/${dealer}/invitations`, {
          email: user.email,
          displayName: "QA preservada",
        });
        assert.equal(invite.status, 409);
        assert.match(invite.body.error, /otro dealer/);
        const raw = randomBytes(32).toString("base64url");
        await owner.query(
          `INSERT INTO public.dealer_invitations(tenant_id,email,display_name,token_hash,invited_by,expires_at,role)
        VALUES($1,$2,'QA invitación antigua',$3,$4,now()+interval '10 minutes','advisor')`,
          [dealer, user.email, digest(raw), admin.id],
        );
        const accept = await call(
          "/invitations/accept",
          { token: raw, password: "Unused-QA-password-123!" },
          "",
        );
        assert.equal(accept.status, 409);
        assert.match(accept.body.error, /otro dealer/);
        assert.equal(
          (
            await owner.query(
              "SELECT accepted_at FROM public.dealer_invitations WHERE token_hash=$1",
              [digest(raw)],
            )
          ).rows[0].accepted_at,
          null,
        );
      }
      assert.equal(mailCount, 0);
      const own = await call("/contacts/dealers", undefined, tokens[1]);
      assert.equal(own.status, 200);
      assert.equal(own.body.dealers.length, 1);
      assert.equal(own.body.dealers[0].id, qa[0]!.tenant_id);
      assert.equal((await call(`/contacts?dealerId=${dealer}`, undefined, tokens[1])).status, 403);
      const directory = await call("/admin/dealers");
      assert.equal(directory.status, 200);
      const text = JSON.stringify(directory.body);
      assert.ok(text.includes(dealer) && text.includes(qa[0]!.tenant_id));
      const saved = (
        await owner.query(
          `SELECT u.id::text,u.email,u.password_hash,m.tenant_id::text,m.role
      FROM public.app_users u JOIN public.user_tenant_memberships m ON m.user_id=u.id WHERE u.id=ANY($1::uuid[]) ORDER BY u.email`,
          [qa.map((user) => user.id)],
        )
      ).rows;
      assert.deepEqual(
        saved,
        qa,
        "Permanent accounts, passwords, roles and dealer must remain unchanged",
      );
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      try {
        await owner.query("DELETE FROM public.dealer_invitations WHERE tenant_id=$1", [dealer]);
        await owner.query(
          "DELETE FROM public.tenants WHERE dealer_id=$1 AND dealer_name='Single dealer QA temporal'",
          [dealer],
        );
        await owner.query("DELETE FROM public.app_sessions WHERE token_hash=ANY($1::text[])", [
          tokens.map(digest),
        ]);
      } finally {
        await runtime.end();
        await owner.end();
      }
    }
  },
);
