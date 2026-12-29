import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import type { Request, Response } from "express";
import { Pool } from "pg";
import { ContactReportsController } from "./contact-reports.controller";
import { CohortReportsController } from "./cohort-reports.controller";

const enabled = process.env.RESULTS_REPORTS_E2E === "1" && Boolean(process.env.DATABASE_URL);

test(
  "results expose live generation time, isolate dealers and deny advisor reporting",
  { skip: !enabled },
  async () => {
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    const dealers = [randomUUID(), randomUUID()];
    const manager = randomUUID(),
      advisor = randomUUID();
    const tokens = [randomBytes(32).toString("base64url"), randomBytes(32).toString("base64url")];
    const hashes = tokens.map((token) => createHash("sha256").update(token).digest("hex"));
    const conversations: string[] = [];
    const day = (
      await pool.query<{ day: string }>(
        "SELECT to_char(now() AT TIME ZONE 'America/Bogota','YYYY-MM-DD') AS day",
      )
    ).rows[0]!.day;
    try {
      for (const [index, userId] of [manager, advisor].entries()) {
        await pool.query(
          "INSERT INTO public.app_users (id,email,display_name,account_type,status) VALUES ($1,$2,'APX07 QA','user','active')",
          [userId, `apx07-${userId}@example.test`],
        );
        await pool.query(
          "INSERT INTO public.app_sessions (user_id,token_hash,expires_at) VALUES ($1,$2,now()+interval '10 minutes')",
          [userId, hashes[index]],
        );
      }
      for (const dealerId of dealers) {
        const contact = randomUUID(),
          conversation = randomUUID(),
          message = randomUUID();
        conversations.push(conversation);
        await pool.query(
          "INSERT INTO public.tenants (dealer_id,dealer_name,timezone,policy_version,status) VALUES ($1,'APX07 QA','America/Bogota','shared_dealer_v1','active')",
          [dealerId],
        );
        await pool.query(
          "INSERT INTO public.contacts (id,tenant_id,provider_contact_id,display_name,preferred_language,consent_state) VALUES ($1,$2,$3,'APX07 buyer QA','es','unknown')",
          [contact, dealerId, `manual:apx07:${contact}`],
        );
        await pool.query(
          "INSERT INTO public.conversations (id,tenant_id,contact_id,provider_conversation_id,channel,assigned_user_id) VALUES ($1,$2,$3,$4,'whatsapp',$5)",
          [conversation, dealerId, contact, `apx07:${conversation}`, advisor],
        );
        for (let index = 0; index < 2; index++) {
          const messageId = index === 0 ? message : randomUUID();
          await pool.query(
            "INSERT INTO public.messages (id,tenant_id,conversation_id,external_id,direction,sender_type,content,status) VALUES ($1,$2,$3,$4,'inbound','client','APX07 QA follow-up','received')",
            [messageId, dealerId, conversation, `apx07:${messageId}`],
          );
        }
      }
      for (const [index, userId] of [manager, advisor].entries()) {
        await pool.query(
          "INSERT INTO public.user_tenant_memberships (user_id,tenant_id,role) VALUES ($1,$2,$3)",
          [userId, dealers[0], index === 0 ? "manager" : "advisor"],
        );
      }
      const contacts = new ContactReportsController(pool);
      const cohorts = new CohortReportsController(pool);
      const get = async (
        kind: "contacts" | "cohorts",
        dealerId: string,
        token: string,
        extra: Record<string, string> = {},
      ) => {
        let status = 200;
        let body: any;
        const response = {
          headersSent: false,
          status(value: number) {
            status = value;
            return this;
          },
          json(value: unknown) {
            body = value;
            return this;
          },
        } as unknown as Response;
        const request = {
          headers: { cookie: `bdc_os_session=${token}` },
          query: { dealerId, from: day, to: day, ...extra },
        } as unknown as Request;
        if (kind === "contacts") await contacts.getContacts(request, response);
        else await cohorts.get(request, response);
        return { status, body };
      };
      const start = Date.now();
      const contactResult = await get("contacts", dealers[0]!, tokens[0]!);
      assert.equal(contactResult.status, 200);
      assert.equal(contactResult.body.summary.newContacts, 1);
      assert.ok(Date.parse(contactResult.body.generatedAt) >= start);
      assert.ok(Date.parse(contactResult.body.generatedAt) <= Date.now());
      for (const kind of ["contacts", "cohorts"] as const) {
        assert.equal((await get(kind, dealers[1]!, tokens[0]!)).status, 403);
        const own = await get(kind, dealers[0]!, tokens[1]!);
        assert.equal(own.status, 403);
        assert.equal(own.body.summary, undefined);
        assert.equal(
          (await get(kind, dealers[0]!, tokens[1]!, { assignedUserId: manager })).status,
          403,
        );
        assert.equal(
          (await get(kind, dealers[0]!, tokens[0]!, { from: "2026-12-29", to: "2026-12-28" }))
            .status,
          400,
        );
      }
      const cohort = await get("cohorts", dealers[0]!, tokens[0]!);
      assert.equal(cohort.body.summary.messages, 2);
      assert.equal(cohort.body.summary.uniqueChats, 1);
      assert.deepEqual(cohort.body.evidence, {
        visits: "pending_source",
        sales: "pending_dms",
        adSpend: "not_connected",
      });
      await pool.query("UPDATE public.conversations SET assigned_user_id=$1 WHERE id=$2", [
        manager,
        conversations[0],
      ]);
      assert.equal((await get("contacts", dealers[0]!, tokens[1]!)).status, 403);
      assert.equal((await get("cohorts", dealers[0]!, tokens[1]!)).status, 403);
      assert.equal((await get("cohorts", dealers[0]!, tokens[0]!)).body.summary.messages, 2);
    } finally {
      await pool.query("DELETE FROM public.tenants WHERE dealer_id=ANY($1::uuid[])", [dealers]);
      await pool.query("DELETE FROM public.app_sessions WHERE token_hash=ANY($1::text[])", [
        hashes,
      ]);
      await pool.query("DELETE FROM public.app_users WHERE id=ANY($1::uuid[])", [
        [manager, advisor],
      ]);
      await pool.end();
    }
  },
);
