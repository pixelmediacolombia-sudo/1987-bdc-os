import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import type { Request, Response } from "express";
import { Pool } from "pg";
import { OpportunitiesController } from "./controllers/opportunities.controller";

const localE2E = process.env.DASHBOARD_PENDING_E2E === "1" && Boolean(process.env.DATABASE_URL);

test("reading, automation and reassignment keep a human reply pending", { skip: !localE2E }, async () => {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const dealerId = randomUUID();
  const userId = randomUUID();
  const managerId = randomUUID();
  const contactId = randomUUID();
  const conversationId = randomUUID();
  const policyId = randomUUID();
  const token = randomBytes(32).toString("base64url");
  const tokenHash = createHash("sha256").update(token).digest("hex");
  const messageIds: string[] = [];
  try {
    await pool.query("INSERT INTO public.app_users (id,email,display_name,account_type,status) VALUES ($1,$2,'Advisor QA','user','active')", [userId, `pending-${userId}@example.test`]);
    await pool.query("INSERT INTO public.app_users (id,email,display_name,account_type,status) VALUES ($1,$2,'Manager QA','user','active')", [managerId, `pending-manager-${managerId}@example.test`]);
    await pool.query(
      `INSERT INTO public.tenants (dealer_id,dealer_name,timezone,policy_version,status,sofia_enabled,qualification_flow_enabled,qualification_signal_enabled)
       VALUES ($1,'Pending QA','America/Bogota','shared_dealer_v1','active',false,false,false)`, [dealerId],
    );
    await pool.query("INSERT INTO public.user_tenant_memberships (user_id,tenant_id) VALUES ($1,$2)", [userId, dealerId]);
    await pool.query("INSERT INTO public.user_tenant_memberships (user_id,tenant_id,role) VALUES ($1,$2,'manager')", [managerId, dealerId]);
    await pool.query(
      `INSERT INTO public.dealer_policy_versions (id,tenant_id,version,base_policy_version,overrides,created_by)
       VALUES ($1,$2,1,'shared_dealer_v1',$3::jsonb,$4)`,
      [policyId, dealerId, JSON.stringify({ responseSlaMinutes: 45 }), userId],
    );
    await pool.query("INSERT INTO public.dealer_policy_active (tenant_id,version_id) VALUES ($1,$2)", [dealerId, policyId]);
    await pool.query("INSERT INTO public.app_sessions (user_id,token_hash,expires_at) VALUES ($1,$2,now()+interval '10 minutes')", [managerId, tokenHash]);
    await pool.query(
      `INSERT INTO public.contacts (id,tenant_id,provider_contact_id,display_name,preferred_language,consent_state)
       VALUES ($1,$2,$3,'Waiting client','es','unknown')`, [contactId, dealerId, `pending:${contactId}`],
    );
    await pool.query(
      `INSERT INTO public.conversations (id,tenant_id,contact_id,provider_conversation_id,channel,state,read_at)
       VALUES ($1,$2,$3,$4,'whatsapp','open',now())`,
      [conversationId, dealerId, contactId, `pending:${conversationId}`],
    );
    const addMessage = async (direction: string, senderType: string, senderUserId: string | null, status: string, minutesAgo: number) => {
      const id = randomUUID();
      messageIds.push(id);
      await pool.query(
        `INSERT INTO public.messages (id,tenant_id,conversation_id,direction,sender_type,sender_user_id,content,status,created_at)
         VALUES ($1,$2,$3,$4,$5,$6,'Synthetic message',$7,now()-($8::int*interval '1 minute'))`,
        [id, dealerId, conversationId, direction, senderType, senderUserId, status, minutesAgo],
      );
    };
    const controller = new OpportunitiesController(pool);
    const dashboard = async () => {
      let status = 200;
      let body: any;
      const response = {
        headersSent: false,
        status(value: number) { status = value; return this; },
        json(value: unknown) { body = value; return this; },
      } as unknown as Response;
      const request = { headers: { cookie: `bdc_os_session=${token}` }, query: { dealerId } } as unknown as Request;
      await controller.getDashboard(request, response);
      assert.equal(status, 200, JSON.stringify(body));
      return body as { metrics: { unreadConversations: number; pendingResponses: number }; attention: Array<{ id: string; waitingSince: string; dueAt: string | null; assignedUserName: string | null; consentState: string }> };
    };
    await addMessage("inbound", "client", null, "received", 5);
    const first = await dashboard();
    assert.equal(first.metrics.unreadConversations, 0);
    assert.equal(first.metrics.pendingResponses, 1);
    const waitingSince = first.attention[0]?.waitingSince;
    assert.equal(new Date(first.attention[0]!.dueAt!).getTime() - new Date(waitingSince!).getTime(), 45 * 60_000);
    await addMessage("outbound", "automation", null, "sent", 4);
    assert.equal((await dashboard()).metrics.pendingResponses, 1);
    await pool.query("UPDATE public.conversations SET assigned_user_id=$2 WHERE id=$1", [conversationId, userId]);
    const reassigned = await dashboard();
    assert.equal(reassigned.metrics.pendingResponses, 1);
    assert.equal(new Date(reassigned.attention[0]!.waitingSince).toISOString(), new Date(waitingSince!).toISOString());
    assert.equal(reassigned.attention[0]?.assignedUserName, "Advisor QA");
    await pool.query("UPDATE public.contacts SET consent_state='denied' WHERE id=$1", [contactId]);
    assert.equal((await dashboard()).attention[0]?.consentState, "denied");
    await addMessage("outbound", "agent", userId, "sent", 3);
    assert.equal((await dashboard()).metrics.pendingResponses, 0);
    await addMessage("inbound", "client", null, "received", 2);
    assert.equal((await dashboard()).metrics.pendingResponses, 1);
  } finally {
    await pool.query("DELETE FROM public.app_sessions WHERE token_hash=$1", [tokenHash]);
    await pool.query("DELETE FROM public.messages WHERE id = ANY($1::uuid[])", [messageIds]);
    await pool.query("DELETE FROM public.conversations WHERE id=$1", [conversationId]);
    await pool.query("DELETE FROM public.contacts WHERE id=$1", [contactId]);
    await pool.query("DELETE FROM public.user_tenant_memberships WHERE tenant_id=$1", [dealerId]);
    await pool.query("DELETE FROM public.tenants WHERE dealer_id=$1", [dealerId]);
    await pool.query("DELETE FROM public.app_users WHERE id=$1", [userId]);
    await pool.query("DELETE FROM public.app_users WHERE id=$1", [managerId]);
    await pool.end();
  }
});
