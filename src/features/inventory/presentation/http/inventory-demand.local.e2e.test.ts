import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import type { Request, Response } from "express";
import { Pool } from "pg";
import { InventoryDemandController } from "./controllers/inventory-demand.controller";
import { ensureInventoryDemandTables } from "@/features/inventory/infrastructure/persistence/postgres/inventory-demand.migration";

const enabled = process.env.INVENTORY_DEMAND_E2E === "1" && Boolean(process.env.DATABASE_URL);
test(
  "PO-R02 records unique unmet demand and gates manual stock tasks",
  { skip: !enabled },
  async () => {
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    const dealerId = randomUUID(),
      managerId = randomUUID(),
      advisorId = randomUUID();
    const contactId = randomUUID(),
      conversationId = randomUUID(),
      opportunityId = randomUUID();
    const token = randomBytes(32).toString("base64url");
    const tokenHash = createHash("sha256").update(token).digest("hex");
    const controller = new InventoryDemandController(pool);
    const request = async (
      method: "record" | "list" | "createTask",
      body?: object,
      demandId?: string,
    ) => {
      let status = 200,
        result: any;
      const response = {
        headersSent: false,
        status(value: number) {
          status = value;
          return this;
        },
        json(value: unknown) {
          result = value;
          return this;
        },
      } as unknown as Response;
      const req = {
        headers: { cookie: `bdc_os_session=${token}` },
        query: { dealerId },
        body,
        params: { demandId },
      } as unknown as Request;
      await controller[method](req, response);
      return { status, result };
    };
    try {
      await ensureInventoryDemandTables(pool);
      await pool.query(
        "INSERT INTO public.app_users (id,email,display_name,account_type,status) VALUES ($1,$2,'Manager R02','user','active'),($3,$4,'Advisor R02','user','active')",
        [managerId, `r02-${managerId}@example.test`, advisorId, `r02-${advisorId}@example.test`],
      );
      await pool.query(
        "INSERT INTO public.tenants (dealer_id,dealer_name,timezone,policy_version,status,sofia_enabled,qualification_flow_enabled,qualification_signal_enabled) VALUES ($1,'R02 QA','America/Bogota','shared_dealer_v1','active',false,false,false)",
        [dealerId],
      );
      await pool.query(
        "INSERT INTO public.user_tenant_memberships (user_id,tenant_id,role) VALUES ($1,$3,'manager'),($2,$3,'advisor')",
        [managerId, advisorId, dealerId],
      );
      await pool.query(
        "INSERT INTO public.app_sessions (user_id,token_hash,expires_at) VALUES ($1,$2,now()+interval '10 minutes')",
        [managerId, tokenHash],
      );
      await pool.query(
        "INSERT INTO public.contacts (id,tenant_id,provider_contact_id,display_name,preferred_language,consent_state) VALUES ($1,$2,$3,'Buyer R02','es','unknown')",
        [contactId, dealerId, `r02:${contactId}`],
      );
      await pool.query(
        "INSERT INTO public.conversations (id,tenant_id,contact_id,provider_conversation_id,channel,state,assigned_user_id) VALUES ($1,$2,$3,$4,'whatsapp','open',$5)",
        [conversationId, dealerId, contactId, `r02:${conversationId}`, advisorId],
      );
      await pool.query(
        "INSERT INTO public.inventory_sources (tenant_id,source_id,state,last_confirmed_at) VALUES ($1,'qa-feed','active',now())",
        [dealerId],
      );
      const unit = async (vin: string, model: string, status: string, price: number) =>
        pool.query(
          `INSERT INTO public.inventory_units
      (tenant_id,source_id,vin,branch_code,stock_number,year,make,model,condition,price_cents,currency,mileage,status,source_updated_at,content_hash,confirmed_version,confirmed_at)
      VALUES ($1,'qa-feed',$2,'main',$2,2024,'Toyota',$3,'used',$4,'USD',10000,$5,now(),repeat('a',64),1,now())`,
          [dealerId, vin, model, price, status],
        );
      await unit("R02-SOLD", "RAV4", "sold", 2100000);
      await unit("R02-ALT", "CX-5", "available", 2000000);
      const input = {
        dealerId,
        conversationId,
        requested: "RAV4",
        alternatives: ["CX-5"],
        budgetUsd: 22000,
        condition: "used",
        optionVins: ["R02-ALT"],
      };
      const first = await request("record", input);
      assert.equal(first.status, 200, JSON.stringify(first.result));
      assert.equal(first.result.kind, "recorded");
      const second = await request("record", input);
      assert.equal(second.result.id, first.result.id);
      const listed = await request("list");
      assert.equal(listed.status, 200, JSON.stringify(listed.result));
      assert.deepEqual(
        listed.result.summary.map((row: any) => [
          row.uniqueContacts,
          row.noMatch,
          row.withAlternative,
          row.soldAtSearch,
        ]),
        [[1, 0, 1, 1]],
      );
      assert.equal(listed.result.items[0].stockMatch, null);
      assert.equal((await request("createTask", {}, first.result.id)).status, 409);
      await unit("R02-NEW", "RAV4", "available", 2150000);
      assert.equal((await request("list")).result.items[0].canCreateTask, false);
      await pool.query("UPDATE public.contacts SET consent_state='granted' WHERE id=$1", [
        contactId,
      ]);
      await pool.query(
        `INSERT INTO public.opportunities (id,tenant_id,contact_id,title,contact_name,amount_cents,currency_code,stage,assigned_user_id)
      VALUES ($1,$2,$3,'RAV4 request','Buyer R02',0,'USD','working',$4)`,
        [opportunityId, dealerId, contactId, advisorId],
      );
      assert.equal((await request("list")).result.items[0].canCreateTask, true);
      await pool.query("UPDATE public.conversations SET assigned_user_id=NULL WHERE id=$1", [
        conversationId,
      ]);
      assert.equal((await request("createTask", {}, first.result.id)).status, 409);
      await pool.query("UPDATE public.conversations SET assigned_user_id=$2 WHERE id=$1", [
        conversationId,
        advisorId,
      ]);
      const created = await request("createTask", {}, first.result.id);
      assert.equal(created.status, 200, JSON.stringify(created.result));
      assert.equal(
        (await request("createTask", {}, first.result.id)).result.taskId,
        created.result.taskId,
      );
      assert.equal(
        (
          await pool.query(
            "SELECT count(*)::int AS count FROM public.crm_tasks WHERE tenant_id=$1",
            [dealerId],
          )
        ).rows[0].count,
        1,
      );
      await pool.query(
        "UPDATE public.inventory_sources SET state='interrupted' WHERE tenant_id=$1",
        [dealerId],
      );
      assert.equal((await request("createTask", {}, first.result.id)).status, 409);
    } finally {
      await pool.query("DELETE FROM public.crm_tasks WHERE tenant_id=$1", [dealerId]);
      await pool.query("DELETE FROM public.inventory_demand WHERE tenant_id=$1", [dealerId]);
      await pool.query("DELETE FROM public.inventory_units WHERE tenant_id=$1", [dealerId]);
      await pool.query("DELETE FROM public.inventory_sources WHERE tenant_id=$1", [dealerId]);
      await pool.query("DELETE FROM public.opportunities WHERE id=$1", [opportunityId]);
      await pool.query("DELETE FROM public.conversations WHERE id=$1", [conversationId]);
      await pool.query("DELETE FROM public.contacts WHERE id=$1", [contactId]);
      await pool.query("DELETE FROM public.app_sessions WHERE token_hash=$1", [tokenHash]);
      await pool.query("DELETE FROM public.user_tenant_memberships WHERE tenant_id=$1", [dealerId]);
      await pool.query("DELETE FROM public.tenants WHERE dealer_id=$1", [dealerId]);
      await pool.query("DELETE FROM public.app_users WHERE id IN ($1,$2)", [managerId, advisorId]);
      await pool.end();
    }
  },
);
