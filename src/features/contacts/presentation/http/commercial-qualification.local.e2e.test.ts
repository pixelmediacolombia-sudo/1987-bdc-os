import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import { Pool } from "pg";
import { createIdentityRouter } from "@/features/identity/presentation/http/identity.routes";

const enabled = process.env.COMMERCIAL_QUALIFICATION_E2E === "1";

test("PO-M02 keeps commercial status separate from SofIA and records a single reviewed transition", { skip: !enabled }, async () => {
  if (!process.env.DATABASE_URL || !process.env.DATABASE_URL.includes("po_m02_qa_")) {
    throw new Error("PO-M02 E2E requires an isolated local QA database");
  }
  const owner = new Pool({ connectionString: process.env.DATABASE_URL });
  const apiPool = new Pool({ connectionString: process.env.DATABASE_URL, options: "-c role=bdc" });
  const tenant = randomUUID();
  const foreignTenant = randomUUID();
  const user = randomUUID();
  const contact = randomUUID();
  const conversation = randomUUID();
  const source = randomUUID();
  const followup = randomUUID();
  const reply = randomUUID();
  const token = randomBytes(32).toString("base64url");
  const tokenHash = createHash("sha256").update(token).digest("hex");
  let server: ReturnType<express.Application["listen"]> | undefined;
  try {
    await owner.query("INSERT INTO public.app_users (id,email,display_name,account_type,status) VALUES ($1,$2,'Ana BDC','user','active')", [user, `po-m02-${user}@example.test`]);
    for (const dealer of [tenant, foreignTenant]) {
      const client = await owner.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT set_config('app.tenant_id',$1,true)", [dealer]);
        await client.query("INSERT INTO public.tenants (dealer_id,dealer_name,timezone,policy_version,status,sofia_enabled,qualification_flow_enabled,qualification_signal_enabled) VALUES ($1,'PO-M02 QA','America/Bogota','shared_dealer_v1','active',false,false,false)", [dealer]);
        if (dealer === tenant) {
          await client.query("INSERT INTO public.contacts (id,tenant_id,provider_contact_id,display_name,phone,preferred_language,consent_state) VALUES ($1,$2,$3,'Ana', '+1 555 0134','es','unknown')", [contact, tenant, `po-m02:${contact}`]);
          await client.query("INSERT INTO public.conversations (id,tenant_id,contact_id,provider_conversation_id,channel,assigned_user_id) VALUES ($1,$2,$3,$4,'whatsapp',$5)", [conversation, tenant, contact, `po-m02:${conversation}`, user]);
          await client.query("INSERT INTO public.messages (id,tenant_id,conversation_id,external_id,direction,sender_type,content,status,created_at) VALUES ($1,$2,$3,$4,'inbound','client','Insiste a las 10:40','received',now()-interval '3 minutes'),($5,$2,$3,$6,'inbound','client','Busco Mazda CX-5 este mes','received',now()-interval '2 minutes')", [source, tenant, conversation, `po-m02:${source}`, followup, `po-m02:${followup}`]);
          await client.query("INSERT INTO public.user_tenant_memberships (user_id,tenant_id,role) VALUES ($1,$2,'advisor')", [user, tenant]);
        }
        await client.query("COMMIT");
      } catch (error) { await client.query("ROLLBACK"); throw error; }
      finally { client.release(); }
    }
    await owner.query("INSERT INTO public.app_sessions (user_id,token_hash,expires_at) VALUES ($1,$2,now()+interval '10 minutes')", [user, tokenHash]);
    const app = express(); app.use(express.json()); app.use("/auth", createIdentityRouter(apiPool, { production: false }));
    server = app.listen(0, "127.0.0.1"); await once(server, "listening");
    const address = server.address(); assert.ok(address && typeof address !== "string");
    const endpoint = (dealer = tenant) => `http://127.0.0.1:${address.port}/auth/conversations/${conversation}/commercial-qualification?dealerId=${dealer}`;
    const request = (body?: Record<string, unknown>, dealer = tenant) => fetch(endpoint(dealer), { method: body ? "PATCH" : "GET", headers: { cookie: `bdc_os_session=${token}`, ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const evidence = { sourceMessageId: source, specificRequest: "", purchaseWindow: "unknown", intentConfirmed: false, bdcReviewed: false, rejectionReason: null };
    assert.equal((await request(undefined, foreignTenant)).status, 403);
    const initial = await request(evidence); assert.equal(initial.status, 200);
    assert.equal((await initial.json() as { qualification: { status: string } }).qualification.status, "unclassified", "insistence alone cannot qualify");
    const high = await request({ ...evidence, specificRequest: "Mazda CX-5", purchaseWindow: "this_month", intentConfirmed: true });
    assert.equal(high.status, 200);
    assert.equal((await high.json() as { qualification: { status: string; ruleVersion: string; policyVersion: string } }).qualification.status, "high_potential");
    const tooSoon = await request({ ...evidence, specificRequest: "Mazda CX-5", purchaseWindow: "this_month", intentConfirmed: true, bdcReviewed: true });
    assert.equal(tooSoon.status, 409, "review needs a confirmed human reply");
    const fixture = await owner.connect();
    try {
      await fixture.query("BEGIN"); await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenant]);
      await fixture.query("INSERT INTO public.messages (id,tenant_id,conversation_id,direction,sender_type,sender_user_id,content,status) VALUES ($1,$2,$3,'outbound','agent',$4,'Sí, confirmo el modelo y el plazo','sent')", [reply, tenant, conversation, user]);
      await fixture.query("COMMIT");
    } catch (error) { await fixture.query("ROLLBACK"); throw error; } finally { fixture.release(); }
    const readyInput = { ...evidence, specificRequest: "Mazda CX-5", purchaseWindow: "this_month", intentConfirmed: true, bdcReviewed: true };
    const ready = await request(readyInput); assert.equal(ready.status, 200);
    const readyBody = await ready.json() as { qualification: { status: string; revision: number; ruleVersion: string; policyVersion: string } };
    assert.equal(readyBody.qualification.status, "ready_to_advance");
    assert.equal(readyBody.qualification.revision, 3);
    assert.equal(readyBody.qualification.ruleVersion, "commercial_qualification_v1");
    assert.equal(readyBody.qualification.policyVersion, "shared_dealer_v1");
    const replay = await request(readyInput); assert.equal(replay.status, 200);
    assert.equal((await replay.json() as { replayed: boolean }).replayed, true);
    const changedSource = await request({ ...readyInput, sourceMessageId: followup });
    assert.equal(changedSource.status, 200, "a reviewed source change is a new revision, not a CAPI event");
    const detail = await request(); assert.equal(detail.status, 200);
    assert.equal((await detail.json() as { history: unknown[] }).history.length, 4);
    const signals = await owner.connect();
    try {
      await signals.query("BEGIN"); await signals.query("SELECT set_config('app.tenant_id',$1,true)", [tenant]);
      assert.equal((await signals.query("SELECT 1 FROM public.capi_events WHERE dealer_id=$1", [tenant])).rowCount, 0,
        "high potential and ready transitions do not emit a Meta event");
      await signals.query("COMMIT");
    } catch (error) { await signals.query("ROLLBACK"); throw error; } finally { signals.release(); }
  } finally {
    if (server) { server.closeAllConnections(); await new Promise<void>((resolve) => server!.close(() => resolve())); }
    await apiPool.end(); await owner.end();
  }
});
