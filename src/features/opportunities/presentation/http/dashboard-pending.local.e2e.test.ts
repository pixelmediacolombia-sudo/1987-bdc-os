import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import type { Request, Response } from "express";
import { Pool } from "pg";
import { OpportunitiesController } from "./controllers/opportunities.controller";
import { ConversationListController } from "@/features/contacts/presentation/http/controllers/conversation-list.controller";
import { ensureAppointmentsTables } from "@/features/appointments/infrastructure/persistence/postgres/appointments.migration";
import { ensureConversationResponseCycles } from "@/features/contacts/infrastructure/persistence/postgres/conversation-response-cycles.migration";

const localE2E = process.env.DASHBOARD_PENDING_E2E === "1" && Boolean(process.env.DATABASE_URL);

test(
  "reading, automation and reassignment keep a human reply pending",
  { skip: !localE2E },
  async () => {
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    const dealerId = randomUUID();
    const userId = randomUUID();
    const managerId = randomUUID();
    const contactId = randomUUID();
    const conversationId = randomUUID();
    const policyId = randomUUID();
    const token = randomBytes(32).toString("base64url");
    const tokenHash = createHash("sha256").update(token).digest("hex");
    const advisorToken = randomBytes(32).toString("base64url");
    const advisorTokenHash = createHash("sha256").update(advisorToken).digest("hex");
    const messageIds: string[] = [];
    try {
      await ensureAppointmentsTables(pool);
      await pool.query(
        "INSERT INTO public.app_users (id,email,display_name,account_type,status) VALUES ($1,$2,'Advisor QA','user','active')",
        [userId, `pending-${userId}@example.test`],
      );
      await pool.query(
        "INSERT INTO public.app_users (id,email,display_name,account_type,status) VALUES ($1,$2,'Manager QA','user','active')",
        [managerId, `pending-manager-${managerId}@example.test`],
      );
      await pool.query(
        `INSERT INTO public.tenants (dealer_id,dealer_name,timezone,policy_version,status,sofia_enabled,qualification_flow_enabled,qualification_signal_enabled)
       VALUES ($1,'Pending QA','America/Bogota','shared_dealer_v1','active',false,false,false)`,
        [dealerId],
      );
      await pool.query(
        "INSERT INTO public.user_tenant_memberships (user_id,tenant_id) VALUES ($1,$2)",
        [userId, dealerId],
      );
      await pool.query(
        "INSERT INTO public.user_tenant_memberships (user_id,tenant_id,role) VALUES ($1,$2,'manager')",
        [managerId, dealerId],
      );
      await pool.query(
        `INSERT INTO public.dealer_policy_versions (id,tenant_id,version,base_policy_version,overrides,created_by)
       VALUES ($1,$2,1,'shared_dealer_v1',$3::jsonb,$4)`,
        [policyId, dealerId, JSON.stringify({ responseSlaMinutes: 45 }), userId],
      );
      await pool.query(
        "INSERT INTO public.dealer_policy_active (tenant_id,version_id) VALUES ($1,$2)",
        [dealerId, policyId],
      );
      await pool.query(
        "INSERT INTO public.app_sessions (user_id,token_hash,expires_at) VALUES ($1,$2,now()+interval '10 minutes')",
        [managerId, tokenHash],
      );
      await pool.query(
        "INSERT INTO public.app_sessions (user_id,token_hash,expires_at) VALUES ($1,$2,now()+interval '10 minutes')",
        [userId, advisorTokenHash],
      );
      await pool.query(
        `INSERT INTO public.contacts (id,tenant_id,provider_contact_id,display_name,preferred_language,consent_state)
       VALUES ($1,$2,$3,'Waiting client','es','unknown')`,
        [contactId, dealerId, `pending:${contactId}`],
      );
      await pool.query(
        `INSERT INTO public.conversations (id,tenant_id,contact_id,provider_conversation_id,channel,state,read_at)
       VALUES ($1,$2,$3,$4,'whatsapp','open',now())`,
        [conversationId, dealerId, contactId, `pending:${conversationId}`],
      );
      const addMessage = async (
        direction: string,
        senderType: string,
        senderUserId: string | null,
        status: string,
        minutesAgo: number,
      ) => {
        const id = randomUUID();
        messageIds.push(id);
        await pool.query(
          `INSERT INTO public.messages (id,tenant_id,conversation_id,direction,sender_type,sender_user_id,content,status,created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$9,$7,now()-($8::int*interval '1 minute'))`,
          [
            id,
            dealerId,
            conversationId,
            direction,
            senderType,
            senderUserId,
            status,
            minutesAgo,
            `Synthetic message ${minutesAgo}`,
          ],
        );
        return id;
      };
      const cycles = async () =>
        (
          await pool.query<{
            opening_message_id: string;
            last_inbound_message_id: string;
            closing_message_id: string | null;
            opened_at: Date;
            last_inbound_at: Date;
            closed_at: Date | null;
          }>(
            "SELECT opening_message_id,last_inbound_message_id,closing_message_id,opened_at,last_inbound_at,closed_at FROM public.conversation_response_cycles WHERE tenant_id=$1 AND conversation_id=$2 ORDER BY opened_at",
            [dealerId, conversationId],
          )
        ).rows;
      const controller = new OpportunitiesController(pool);
      const dashboard = async (sessionToken = token) => {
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
          headers: { cookie: `bdc_os_session=${sessionToken}` },
          query: { dealerId },
        } as unknown as Request;
        await controller.getDashboard(request, response);
        assert.equal(status, 200, JSON.stringify(body));
        return body as {
          metrics: { unreadConversations: number; pendingResponses: number };
          attention: Array<{
            id: string;
            waitingSince: string;
            lastInboundAt: string;
            dueAt: string | null;
            summary: string;
            assignedUserId: string | null;
            assignedUserName: string | null;
            consentState: string;
            appointmentStatus: string | null;
            appointmentTitle: string | null;
            priorNoShowAt: string | null;
          }>;
        };
      };
      const listController = new ConversationListController(pool);
      const focusedList = async (
        sessionToken: string,
        selectedConversationId: string,
        scopeId = dealerId,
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
          headers: { cookie: `bdc_os_session=${sessionToken}` },
          query: { dealerId: scopeId, conversationId: selectedConversationId },
        } as unknown as Request;
        await listController.getConversations(request, response);
        return { status, body };
      };
      const firstInboundId = await addMessage("inbound", "client", null, "received", 52);
      const first = await dashboard();
      assert.equal(first.metrics.unreadConversations, 0);
      assert.equal(first.metrics.pendingResponses, 1);
      assert.equal((await dashboard(advisorToken)).metrics.pendingResponses, 0);
      assert.equal(
        (await focusedList(advisorToken, conversationId)).body.total,
        0,
        "unassigned conversations remain outside advisor scope",
      );
      assert.equal(
        (await focusedList(token, conversationId)).body.conversations[0]?.id,
        conversationId,
      );
      assert.equal((await focusedList(token, randomUUID())).body.total, 0);
      assert.equal((await focusedList(token, conversationId, randomUUID())).status, 403);
      const waitingSince = first.attention[0]?.waitingSince;
      assert.equal((await cycles())[0]?.opening_message_id, firstInboundId);
      assert.equal(
        new Date(first.attention[0]!.dueAt!).getTime() - new Date(waitingSince!).getTime(),
        45 * 60_000,
      );
      await addMessage("outbound", "automation", null, "sent", 42);
      assert.equal((await dashboard()).metrics.pendingResponses, 1);
      const reminderId = await addMessage("inbound", "client", null, "received", 12);
      const repeated = await dashboard();
      assert.equal(
        new Date(repeated.attention[0]!.waitingSince).toISOString(),
        new Date(waitingSince!).toISOString(),
      );
      assert.equal(
        new Date(repeated.attention[0]!.dueAt!).getTime(),
        new Date(waitingSince!).getTime() + 45 * 60_000,
      );
      assert.ok(
        new Date(repeated.attention[0]!.lastInboundAt).getTime() >
          new Date(waitingSince!).getTime(),
      );
      assert.equal(repeated.attention[0]!.summary, "Synthetic message 12");
      assert.equal((await cycles())[0]?.last_inbound_message_id, reminderId);
      assert.equal((await cycles())[0]?.opening_message_id, firstInboundId);
      await pool.query("UPDATE public.conversations SET assigned_user_id=$2 WHERE id=$1", [
        conversationId,
        userId,
      ]);
      const reassigned = await dashboard();
      assert.equal(reassigned.metrics.pendingResponses, 1);
      assert.equal((await dashboard(advisorToken)).metrics.pendingResponses, 1);
      assert.equal(
        (await focusedList(advisorToken, conversationId)).body.conversations[0]?.id,
        conversationId,
      );
      assert.equal(
        new Date(reassigned.attention[0]!.waitingSince).toISOString(),
        new Date(waitingSince!).toISOString(),
      );
      assert.equal(reassigned.attention[0]?.assignedUserName, "Advisor QA");
      assert.equal(reassigned.attention[0]?.assignedUserId, userId);
      const appointmentId = randomUUID();
      await pool.query(
        "INSERT INTO public.appointments (id,tenant_id,contact_id,assigned_user_id,title,starts_at,ends_at,status,created_by_user_id) VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5,now()-interval '1 day',now()-interval '23 hours','no_show',$4::uuid)",
        [appointmentId, dealerId, contactId, userId, "Visita QA"],
      );
      const withAppointment = await dashboard();
      assert.equal(withAppointment.attention[0]?.appointmentStatus, "no_show");
      assert.equal(withAppointment.attention[0]?.appointmentTitle, "Visita QA");
      assert.equal(
        new Date(withAppointment.attention[0]!.waitingSince).toISOString(),
        new Date(waitingSince!).toISOString(),
      );
      assert.equal(withAppointment.attention[0]?.priorNoShowAt, null);
      const laterAppointmentId = randomUUID();
      await pool.query(
        "INSERT INTO public.appointments (id,tenant_id,contact_id,assigned_user_id,title,starts_at,ends_at,status,created_by_user_id) VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5,now()+interval '1 day',now()+interval '25 hours','scheduled',$4::uuid)",
        [laterAppointmentId, dealerId, contactId, userId, "Nueva visita QA"],
      );
      const withNewAppointment = await dashboard();
      assert.equal(withNewAppointment.attention[0]?.appointmentStatus, "scheduled");
      assert.equal(withNewAppointment.attention[0]?.appointmentTitle, "Nueva visita QA");
      assert.ok(withNewAppointment.attention[0]?.priorNoShowAt);
      assert.ok(new Date(withNewAppointment.attention[0]!.priorNoShowAt!).getTime() < Date.now());
      assert.equal(
        new Date((await dashboard(advisorToken)).attention[0]!.priorNoShowAt!).getTime(),
        new Date(withNewAppointment.attention[0]!.priorNoShowAt!).getTime(),
      );
      const priorityContactId = randomUUID();
      const priorityConversationId = randomUUID();
      const priorityMessageId = randomUUID();
      await pool.query(
        "INSERT INTO public.contacts (id,tenant_id,provider_contact_id,display_name,preferred_language,consent_state) VALUES ($1,$2,$3,'Blocked client','es','denied')",
        [priorityContactId, dealerId, `pending:${priorityContactId}`],
      );
      await pool.query(
        "INSERT INTO public.conversations (id,tenant_id,contact_id,provider_conversation_id,channel,state,read_at) VALUES ($1,$2,$3,$4,'whatsapp','open',now())",
        [priorityConversationId, dealerId, priorityContactId, `pending:${priorityConversationId}`],
      );
      await pool.query(
        "INSERT INTO public.messages (id,tenant_id,conversation_id,direction,sender_type,content,status,created_at) VALUES ($1,$2,$3,'inbound','client','Opt-out QA','received',now()-interval '1 minute')",
        [priorityMessageId, dealerId, priorityConversationId],
      );
      const ranked = await dashboard();
      assert.equal(ranked.metrics.pendingResponses, 2);
      assert.equal(ranked.attention[0]?.id, priorityConversationId);
      assert.equal(ranked.attention[0]?.consentState, "denied");
      assert.equal(ranked.attention[1]?.id, conversationId);
      await pool.query("DELETE FROM public.messages WHERE id=$1", [priorityMessageId]);
      await pool.query("DELETE FROM public.conversations WHERE id=$1", [priorityConversationId]);
      await pool.query("DELETE FROM public.contacts WHERE id=$1", [priorityContactId]);
      await pool.query("UPDATE public.contacts SET consent_state='denied' WHERE id=$1", [
        contactId,
      ]);
      assert.equal((await dashboard()).attention[0]?.consentState, "denied");
      // A draft created before the customer's message still closes the wait when sent.
      const draftId = await addMessage("outbound", "agent", userId, "pending", 60);
      assert.equal((await dashboard()).metrics.pendingResponses, 1);
      await pool.query("UPDATE public.messages SET status='sent' WHERE id=$1", [draftId]);
      assert.equal((await dashboard()).metrics.pendingResponses, 0);
      assert.equal((await cycles())[0]?.closing_message_id, draftId);
      assert.ok((await cycles())[0]?.closed_at);
      assert.ok(
        Math.abs(
          (await cycles())[0]!.closed_at!.getTime() -
            new Date(waitingSince!).getTime() -
            52 * 60_000,
        ) < 10_000,
      );
      await ensureConversationResponseCycles(pool);
      assert.equal((await dashboard()).metrics.pendingResponses, 0);
      assert.equal((await cycles()).length, 1);
      const nextInboundId = await addMessage("inbound", "client", null, "received", 2);
      const nextCycle = await dashboard();
      assert.equal(nextCycle.metrics.pendingResponses, 1);
      assert.ok(
        new Date(nextCycle.attention[0]!.waitingSince).getTime() >
          new Date(waitingSince!).getTime(),
      );
      assert.equal((await cycles()).length, 2);
      assert.equal((await cycles())[1]?.opening_message_id, nextInboundId);
    } finally {
      await pool.query("DELETE FROM public.app_sessions WHERE token_hash=$1", [tokenHash]);
      await pool.query("DELETE FROM public.app_sessions WHERE token_hash=$1", [advisorTokenHash]);
      await pool.query("DELETE FROM public.messages WHERE id = ANY($1::uuid[])", [messageIds]);
      await pool.query("DELETE FROM public.conversations WHERE id=$1", [conversationId]);
      await pool.query("DELETE FROM public.contacts WHERE id=$1", [contactId]);
      await pool.query("DELETE FROM public.user_tenant_memberships WHERE tenant_id=$1", [dealerId]);
      await pool.query("DELETE FROM public.tenants WHERE dealer_id=$1", [dealerId]);
      await pool.query("DELETE FROM public.app_users WHERE id=$1", [userId]);
      await pool.query("DELETE FROM public.app_users WHERE id=$1", [managerId]);
      await pool.end();
    }
  },
);
