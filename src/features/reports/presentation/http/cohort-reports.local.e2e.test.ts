import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import type { Request, Response } from "express";
import { Pool } from "pg";
import { CohortReportsController } from "./cohort-reports.controller";

const enabled = process.env.COHORT_REPORTS_E2E === "1" && Boolean(process.env.DATABASE_URL);

test(
  "cohorts attribute A/B messages, BDC review and appointment to the source message",
  { skip: !enabled },
  async () => {
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    const dealerId = randomUUID(),
      userId = randomUUID(),
      contactId = randomUUID();
    const conversationId = randomUUID(),
      opportunityId = randomUUID(),
      appointmentId = randomUUID();
    const messages = [randomUUID(), randomUUID(), randomUUID()];
    const token = randomBytes(32).toString("base64url");
    const tokenHash = createHash("sha256").update(token).digest("hex");
    const day = (
      await pool.query<{ day: string }>(
        "SELECT to_char(now() AT TIME ZONE 'America/Bogota','YYYY-MM-DD') AS day",
      )
    ).rows[0]!.day;
    try {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT set_config('app.tenant_id',$1,true)", [dealerId]);
        await client.query(
          "INSERT INTO public.tenants (dealer_id,dealer_name,timezone,policy_version,status) VALUES ($1,'PO-R01 QA','America/Bogota','shared_dealer_v1','active')",
          [dealerId],
        );
        await client.query(
          "INSERT INTO public.app_users (id,email,display_name,account_type,status) VALUES ($1,$2,'Cohort QA manager','user','active')",
          [userId, `cohort-${userId}@example.test`],
        );
        await client.query(
          "INSERT INTO public.user_tenant_memberships (user_id,tenant_id,role) VALUES ($1,$2,'manager')",
          [userId, dealerId],
        );
        await client.query(
          "INSERT INTO public.app_sessions (user_id,token_hash,expires_at) VALUES ($1,$2,now()+interval '10 minutes')",
          [userId, tokenHash],
        );
        await client.query(
          "INSERT INTO public.contacts (id,tenant_id,provider_contact_id,display_name,preferred_language,consent_state) VALUES ($1,$2,$3,'Cohort buyer','es','granted')",
          [contactId, dealerId, `cohort:${contactId}`],
        );
        await client.query(
          "INSERT INTO public.conversations (id,tenant_id,contact_id,provider_conversation_id,channel,assigned_user_id) VALUES ($1,$2,$3,$4,'whatsapp',$5)",
          [conversationId, dealerId, contactId, `cohort:${conversationId}`, userId],
        );
        for (const messageId of messages) {
          await client.query(
            "INSERT INTO public.messages (id,tenant_id,conversation_id,external_id,direction,sender_type,content,status) VALUES ($1,$2,$3,$4,'inbound','client','Cohort request','received')",
            [messageId, dealerId, conversationId, `cohort:${messageId}`],
          );
        }
        for (const [index, messageId] of messages.entries()) {
          if (index === 2) break;
          await client.query(
            "INSERT INTO public.marketing_touchpoints (tenant_id,contact_id,conversation_id,message_id,provider_message_id,channel,campaign_id,ad_id) VALUES ($1,$2,$3,$4,$5,'whatsapp','Campaign QA',$6)",
            [
              dealerId,
              contactId,
              conversationId,
              messageId,
              `cohort:${messageId}`,
              index === 0 ? "Ad A" : "Ad B",
            ],
          );
        }
        await client.query(
          "INSERT INTO public.commercial_qualification (tenant_id,contact_id,status,reason_code,rule_version,policy_version,source_message_id,purchase_window,bdc_reviewed_by,bdc_reviewed_at) VALUES ($1,$2,'ready_to_advance','bdc_confirmed','commercial_qualification_v1','shared_dealer_v1',$3,'this_month',$4,now())",
          [dealerId, contactId, messages[1], userId],
        );
        await client.query(
          "INSERT INTO public.opportunities (id,tenant_id,contact_id,title,contact_name,amount_cents,stage) VALUES ($1,$2,$3,'QA SUV','Cohort buyer',0,'working')",
          [opportunityId, dealerId, contactId],
        );
        await client.query(
          "INSERT INTO public.commercial_signal_ledger (tenant_id,opportunity_id,contact_id,source_message_id,status,reason_code,rule_version) VALUES ($1,$2,$3,$4,'compared','eligible_for_comparison','commercial_signal_v1')",
          [dealerId, opportunityId, contactId, messages[1]],
        );
        await client.query(
          "INSERT INTO public.appointments (id,tenant_id,contact_id,opportunity_id,title,starts_at,ends_at,status) VALUES ($1,$2,$3,$4,'QA visit',now()+interval '2 days',now()+interval '2 days 1 hour','confirmed')",
          [appointmentId, dealerId, contactId, opportunityId],
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
      const controller = new CohortReportsController(pool);
      const get = async (channel = "") => {
        let status = 200;
        let body: any;
        const response = {
          headersSent: false,
          status(code: number) {
            status = code;
            return this;
          },
          json(data: unknown) {
            body = data;
            return this;
          },
        } as unknown as Response;
        const request = {
          headers: { cookie: `bdc_os_session=${token}` },
          query: { dealerId, from: day, to: day, channel },
        } as unknown as Request;
        await controller.get(request, response);
        assert.equal(status, 200, JSON.stringify(body));
        return body;
      };
      const result = await get();
      assert.deepEqual(result.summary, {
        messages: 3,
        uniqueChats: 1,
        qualifiedContacts: 1,
        linkedAppointments: 1,
      });
      assert.equal(result.cohorts.length, 3);
      assert.equal(result.cohorts.find((row: any) => row.adId === "Ad A")?.qualifiedContacts, 0);
      assert.equal(result.cohorts.find((row: any) => row.adId === "Ad B")?.qualifiedContacts, 1);
      assert.equal(result.cohorts.find((row: any) => row.adId === "Ad B")?.linkedAppointments, 1);
      assert.equal(result.cohorts.find((row: any) => row.adId === null)?.messages, 1);
      assert.deepEqual((await get("instagram")).summary, {
        messages: 0,
        uniqueChats: 0,
        qualifiedContacts: 0,
        linkedAppointments: 0,
      });
    } finally {
      await pool.query("DELETE FROM public.tenants WHERE dealer_id=$1", [dealerId]);
      await pool.query("DELETE FROM public.app_sessions WHERE token_hash=$1", [tokenHash]);
      await pool.query("DELETE FROM public.app_users WHERE id=$1", [userId]);
      await pool.end();
    }
  },
);
