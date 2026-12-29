import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import type { Request, Response } from "express";
import { Pool } from "pg";
import { OpportunitiesController } from "./controllers/opportunities.controller";
import { ensureAppointmentsTables } from "@/features/appointments/infrastructure/persistence/postgres/appointments.migration";
import { ensureConversationResponseCycles } from "@/features/contacts/infrastructure/persistence/postgres/conversation-response-cycles.migration";

const enabled = process.env.DASHBOARD_PENDING_E2E === "1" && Boolean(process.env.DATABASE_URL);

test(
  "the active response policy affects only its dealer and preserves the original wait",
  { skip: !enabled },
  async () => {
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    const dealerA = randomUUID();
    const dealerB = randomUUID();
    const managerId = randomUUID();
    const contactA = randomUUID();
    const contactB = randomUUID();
    const conversationA = randomUUID();
    const conversationB = randomUUID();
    const policyA = randomUUID();
    const policyB = randomUUID();
    const policyA2 = randomUUID();
    const token = randomBytes(32).toString("base64url");
    const tokenHash = createHash("sha256").update(token).digest("hex");
    const controller = new OpportunitiesController(pool);
    const dashboard = async (dealerId: string) => {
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
        query: { dealerId },
      } as unknown as Request;
      await controller.getDashboard(request, response);
      assert.equal(status, 200, JSON.stringify(body));
      return body as {
        metrics: { pendingResponses: number };
        attention: Array<{
          id: string;
          waitingSince: string;
          dueAt: string | null;
          bdcAbandonedAfterMinutes: number | null;
          bdcEscalateAfterMinutes: number | null;
        }>;
      };
    };
    try {
      await ensureAppointmentsTables(pool);
      await ensureConversationResponseCycles(pool);
      await pool.query(
        "INSERT INTO public.app_users (id,email,display_name,account_type,status) VALUES ($1,$2,'Policy QA manager','user','active')",
        [managerId, `policy-dashboard-${managerId}@example.test`],
      );
      await pool.query(
        "INSERT INTO public.tenants (dealer_id,dealer_name,timezone,policy_version,status,sofia_enabled,qualification_flow_enabled,qualification_signal_enabled) VALUES ($1,'Policy QA A','America/Bogota','shared_dealer_v1','active',false,false,false),($2,'Policy QA B','America/Bogota','shared_dealer_v1','active',false,false,false)",
        [dealerA, dealerB],
      );
      await pool.query(
        "INSERT INTO public.user_tenant_memberships (user_id,tenant_id,role) VALUES ($1,$2,'manager'),($1,$3,'manager')",
        [managerId, dealerA, dealerB],
      );
      await pool.query(
        "INSERT INTO public.app_sessions (user_id,token_hash,expires_at) VALUES ($1,$2,now()+interval '10 minutes')",
        [managerId, tokenHash],
      );
      await pool.query(
        "INSERT INTO public.contacts (id,tenant_id,provider_contact_id,display_name,preferred_language,consent_state) VALUES ($1,$2,$3,'Comprador A','es','unknown'),($4,$5,$6,'Comprador B','es','unknown')",
        [contactA, dealerA, `policy:${contactA}`, contactB, dealerB, `policy:${contactB}`],
      );
      await pool.query(
        "INSERT INTO public.conversations (id,tenant_id,contact_id,provider_conversation_id,channel,state,read_at) VALUES ($1,$2,$3,$4,'whatsapp','open',now()),($5,$6,$7,$8,'whatsapp','open',now())",
        [
          conversationA,
          dealerA,
          contactA,
          `policy:${conversationA}`,
          conversationB,
          dealerB,
          contactB,
          `policy:${conversationB}`,
        ],
      );
      await pool.query(
        "INSERT INTO public.messages (tenant_id,conversation_id,direction,sender_type,content,status,created_at) VALUES ($1,$2,'inbound','client','Consulta A','received',now()-interval '40 minutes'),($3,$4,'inbound','client','Consulta B','received',now()-interval '40 minutes')",
        [dealerA, conversationA, dealerB, conversationB],
      );

      const beforeA = await dashboard(dealerA);
      const beforeB = await dashboard(dealerB);
      assert.equal(beforeA.metrics.pendingResponses, 1);
      assert.equal(beforeB.metrics.pendingResponses, 1);
      assert.equal(beforeA.attention[0]?.id, conversationA);
      assert.equal(beforeB.attention[0]?.id, conversationB);
      assert.equal(beforeA.attention[0]?.dueAt, null);
      assert.equal(beforeB.attention[0]?.dueAt, null);
      assert.equal(beforeA.attention[0]?.bdcAbandonedAfterMinutes, null);
      assert.equal(beforeB.attention[0]?.bdcEscalateAfterMinutes, null);
      const waitingA = new Date(beforeA.attention[0]!.waitingSince).getTime();
      const waitingB = new Date(beforeB.attention[0]!.waitingSince).getTime();

      await pool.query(
        "INSERT INTO public.dealer_policy_versions (id,tenant_id,version,base_policy_version,overrides,created_by) VALUES ($1,$2,1,'shared_dealer_v1',$3::jsonb,$4),($5,$6,1,'shared_dealer_v1',$7::jsonb,$4)",
        [
          policyA,
          dealerA,
          JSON.stringify({ responseSlaMinutes: 30, bdcEscalateAfterMinutes: 35 }),
          managerId,
          policyB,
          dealerB,
          JSON.stringify({ responseSlaMinutes: 90, bdcAbandonedAfterMinutes: 35 }),
        ],
      );
      await pool.query(
        "INSERT INTO public.dealer_policy_active (tenant_id,version_id) VALUES ($1,$2),($3,$4)",
        [dealerA, policyA, dealerB, policyB],
      );
      const activeA = await dashboard(dealerA);
      const activeB = await dashboard(dealerB);
      assert.equal(new Date(activeA.attention[0]!.dueAt!).getTime(), waitingA + 30 * 60_000);
      assert.equal(new Date(activeB.attention[0]!.dueAt!).getTime(), waitingB + 90 * 60_000);
      assert.equal(activeA.attention[0]?.bdcEscalateAfterMinutes, 35);
      assert.equal(activeA.attention[0]?.bdcAbandonedAfterMinutes, null);
      assert.equal(activeB.attention[0]?.bdcAbandonedAfterMinutes, 35);
      assert.equal(activeB.attention[0]?.bdcEscalateAfterMinutes, null);
      assert.ok(new Date(activeA.attention[0]!.dueAt!).getTime() < Date.now());
      assert.ok(new Date(activeB.attention[0]!.dueAt!).getTime() > Date.now());

      await pool.query(
        "INSERT INTO public.dealer_policy_versions (id,tenant_id,version,base_policy_version,overrides,created_by) VALUES ($1,$2,2,'shared_dealer_v1',$3::jsonb,$4)",
        [policyA2, dealerA, JSON.stringify({ responseSlaMinutes: 60 }), managerId],
      );
      await pool.query("UPDATE public.dealer_policy_active SET version_id=$2 WHERE tenant_id=$1", [
        dealerA,
        policyA2,
      ]);
      const changedA = await dashboard(dealerA);
      const unchangedB = await dashboard(dealerB);
      assert.equal(new Date(changedA.attention[0]!.waitingSince).getTime(), waitingA);
      assert.equal(new Date(unchangedB.attention[0]!.waitingSince).getTime(), waitingB);
      assert.equal(new Date(changedA.attention[0]!.dueAt!).getTime(), waitingA + 60 * 60_000);
      assert.equal(changedA.attention[0]?.bdcEscalateAfterMinutes, null);
      assert.equal(unchangedB.attention[0]?.bdcAbandonedAfterMinutes, 35);
      assert.equal(new Date(unchangedB.attention[0]!.dueAt!).getTime(), waitingB + 90 * 60_000);
    } finally {
      await pool.query("DELETE FROM public.app_sessions WHERE token_hash=$1", [tokenHash]);
      await pool.query("DELETE FROM public.messages WHERE tenant_id=ANY($1::uuid[])", [
        [dealerA, dealerB],
      ]);
      await pool.query("DELETE FROM public.conversations WHERE id=ANY($1::uuid[])", [
        [conversationA, conversationB],
      ]);
      await pool.query("DELETE FROM public.contacts WHERE id=ANY($1::uuid[])", [
        [contactA, contactB],
      ]);
      await pool.query(
        "DELETE FROM public.user_tenant_memberships WHERE tenant_id=ANY($1::uuid[])",
        [[dealerA, dealerB]],
      );
      await pool.query("DELETE FROM public.tenants WHERE dealer_id=ANY($1::uuid[])", [
        [dealerA, dealerB],
      ]);
      await pool.query("DELETE FROM public.app_users WHERE id=$1", [managerId]);
      await pool.end();
    }
  },
);
