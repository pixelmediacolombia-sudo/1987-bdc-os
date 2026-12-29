import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import type { Request, Response } from "express";
import { Pool } from "pg";
import { ContactReportsController } from "./contact-reports.controller";

const localE2E = process.env.REPORTS_E2E === "1" && Boolean(process.env.DATABASE_URL);

test(
  "report channel and assignee filters match the same conversation",
  { skip: !localE2E },
  async () => {
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    const dealer = (
      await pool.query<{ dealer_id: string; id: string }>(
        `SELECT t.dealer_id,u.id FROM public.tenants t
      JOIN public.user_tenant_memberships m ON m.tenant_id=t.dealer_id
      JOIN public.app_users u ON u.id=m.user_id
     WHERE u.email='perf-user-1@example.test' LIMIT 1`,
      )
    ).rows[0];
    assert.ok(dealer, "Synthetic performance dealer is required");
    const token = randomBytes(32).toString("base64url");
    const tokenHash = createHash("sha256").update(token).digest("hex");
    const advisors = [randomUUID(), randomUUID()];
    const managerId = randomUUID();
    const contactId = randomUUID();
    const conversations = [randomUUID(), randomUUID()];
    const date = (
      await pool.query<{ day: string }>(
        "SELECT to_char(now() AT TIME ZONE 'America/Bogota','YYYY-MM-DD') AS day",
      )
    ).rows[0]!.day;
    try {
      await pool.query(
        "INSERT INTO public.app_users (id,email,display_name,account_type,status) VALUES ($1,$2,'Report QA manager','user','active')",
        [managerId, `report-manager-${managerId}@example.test`],
      );
      await pool.query(
        "INSERT INTO public.user_tenant_memberships (user_id,tenant_id,role) VALUES ($1,$2,'manager')",
        [managerId, dealer.dealer_id],
      );
      for (const [index, advisor] of advisors.entries()) {
        await pool.query(
          `INSERT INTO public.app_users (id,email,display_name,account_type,status)
         VALUES ($1,$2,$3,'user','active')`,
          [advisor, `report-${advisor}@example.test`, `Report QA ${index + 1}`],
        );
        await pool.query(
          "INSERT INTO public.user_tenant_memberships (user_id,tenant_id) VALUES ($1,$2)",
          [advisor, dealer.dealer_id],
        );
      }
      await pool.query(
        "INSERT INTO public.app_sessions (user_id,token_hash,expires_at) VALUES ($1,$2,now()+interval '10 minutes')",
        [managerId, tokenHash],
      );
      await pool.query(
        `INSERT INTO public.contacts (id,tenant_id,provider_contact_id,display_name,preferred_language,consent_state)
       VALUES ($1,$2,$3,'Report QA cross-filter','es','unknown')`,
        [contactId, dealer.dealer_id, `report:${contactId}`],
      );
      for (const [index, conversationId] of conversations.entries()) {
        await pool.query(
          `INSERT INTO public.conversations (id,tenant_id,contact_id,provider_conversation_id,channel,state,assigned_user_id)
         VALUES ($1,$2,$3,$4,$5,'open',$6)`,
          [
            conversationId,
            dealer.dealer_id,
            contactId,
            `report:${conversationId}`,
            index === 0 ? "whatsapp" : "instagram",
            advisors[index],
          ],
        );
      }
      const controller = new ContactReportsController(pool);
      const getReport = async (channel: string, assignedUserId: string) => {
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
          query: { dealerId: dealer.dealer_id, from: date, to: date, channel, assignedUserId },
        } as unknown as Request;
        await controller.getContacts(request, response);
        assert.equal(status, 200, JSON.stringify(body));
        return body as {
          summary: { newContacts: number };
          channels: Array<{ channel: string; contacts: number }>;
          recentContacts: Array<{ id: string; channels: string[] }>;
        };
      };
      const mismatch = await getReport("whatsapp", advisors[1]);
      assert.equal(mismatch.summary.newContacts, 0);
      assert.deepEqual(mismatch.channels, []);
      const matching = await getReport("instagram", advisors[1]);
      assert.equal(matching.summary.newContacts, 1);
      assert.deepEqual(matching.channels, [{ channel: "instagram", contacts: 1 }]);
      assert.deepEqual(matching.recentContacts.find((row) => row.id === contactId)?.channels, [
        "instagram",
      ]);
      const advisorOnly = await getReport("", advisors[1]);
      assert.deepEqual(advisorOnly.channels, [{ channel: "instagram", contacts: 1 }]);
    } finally {
      await pool.query("DELETE FROM public.app_sessions WHERE token_hash=$1", [tokenHash]);
      await pool.query("DELETE FROM public.conversations WHERE id = ANY($1::uuid[])", [
        conversations,
      ]);
      await pool.query("DELETE FROM public.contacts WHERE id=$1", [contactId]);
      await pool.query(
        "DELETE FROM public.user_tenant_memberships WHERE user_id = ANY($1::uuid[])",
        [[...advisors, managerId]],
      );
      await pool.query("DELETE FROM public.app_users WHERE id = ANY($1::uuid[])", [
        [...advisors, managerId],
      ]);
      await pool.end();
    }
  },
);
