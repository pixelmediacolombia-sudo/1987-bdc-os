import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import test from "node:test";
import express from "express";
import { Pool } from "pg";
import { parseMetaWebhookPayload } from "@/features/meta/domain/meta-webhook.parser";
import { withTenant } from "@/features/identity/infrastructure/persistence/postgres/tenant-transaction";
import { ensureRuntimeRolePrivileges } from "@/infrastructure/database/runtime-role.migration";
import { PostgresQualificationSignalRepository } from "@/modules/control/infrastructure/persistence/postgres/postgres-qualification-signal.repository";
import { PostgresWebhookRepository } from "@/modules/webhooks/infrastructure/persistence/postgres/postgres-webhook.repository";
import { ensureQualificationSignalTables } from "@/modules/webhooks/infrastructure/persistence/postgres/qualification-signals.migration";
import { ensureMarketingAttribution } from "@/modules/webhooks/infrastructure/persistence/postgres/marketing-attribution.migration";
import { createAttributionReviewRoutes } from "@/features/identity/presentation/http/routes/attribution-review.routes";

const enabled = process.env.MARKETING_ATTRIBUTION_E2E === "1" && Boolean(process.env.DATABASE_URL);

test(
  "QA-018 keeps A and B, attributes qualification to B, and never inherits a click for organic or another dealer",
  { skip: !enabled },
  async () => {
    const fixturePool = new Pool({
      connectionString: process.env.DATABASE_MIGRATION_URL ?? process.env.DATABASE_URL,
    });
    const runtimePool = new Pool({
      connectionString: process.env.DATABASE_URL,
      options: "-c role=bdc",
    });
    const dealers = [randomUUID(), randomUUID()];
    const phones = [`qa-m01-phone-${randomUUID()}`, `qa-m01-phone-${randomUUID()}`];
    const providerContactId = `qa-m01-contact-${randomUUID()}`;
    const webhook = new PostgresWebhookRepository(runtimePool);
    const signals = new PostgresQualificationSignalRepository(runtimePool);
    let server: Server | undefined;
    const users = [randomUUID(), randomUUID(), randomUUID()];
    try {
      await ensureRuntimeRolePrivileges(fixturePool);
      for (const [index, dealerId] of dealers.entries()) {
        await fixturePool.query(
          `INSERT INTO public.tenants
          (dealer_id,dealer_name,timezone,policy_version,status,sofia_enabled,qualification_flow_enabled,qualification_signal_enabled,meta_capi_enabled)
         VALUES ($1,$2,'America/Bogota','shared_dealer_v1','active',false,false,true,false)`,
          [dealerId, `PO-M01 QA dealer ${index + 1}`],
        );
        await withTenant(runtimePool, dealerId, (client) =>
          client.query(
            `INSERT INTO public.meta_messaging_connections (tenant_id,whatsapp_phone_number_id)
         VALUES ($1,$2)`,
            [dealerId, phones[index]],
          ),
        );
      }

      const inbound = async (
        dealerIndex: number,
        externalId: string,
        referral?: Record<string, string>,
      ) => {
        const payload = {
          object: "whatsapp_business_account",
          entry: [
            {
              id: `waba-${dealerIndex}`,
              changes: [
                {
                  value: {
                    metadata: { phone_number_id: phones[dealerIndex] },
                    messages: [
                      {
                        id: externalId,
                        from: providerContactId,
                        timestamp: "1797800000",
                        type: "text",
                        text: { body: `Synthetic ${externalId}` },
                        ...(referral ? { referral } : {}),
                      },
                    ],
                  },
                },
              ],
            },
          ],
        };
        const raw = Buffer.from(JSON.stringify(payload));
        const [event] = parseMetaWebhookPayload(payload, raw, "qa-signature");
        assert.ok(event);
        return webhook.process(event);
      };

      await inbound(0, "qa-018-A", {
        ctwa_clid: "click-A",
        source_id: "ad-A",
        campaign_id: "campaign-A",
      });
      await inbound(0, "qa-018-B", {
        ctwa_clid: "click-B",
        source_id: "ad-B",
        campaign_id: "campaign-B",
      });
      await inbound(0, "qa-018-B", {
        ctwa_clid: "click-B",
        source_id: "ad-B",
        campaign_id: "campaign-B",
      });
      await inbound(0, "qa-018-organic");
      await inbound(1, "qa-018-X", { ctwa_clid: "click-X", source_id: "ad-X" });
      await inbound(1, "qa-018-organic-X");

      const firstDealer = await withTenant(runtimePool, dealers[0], async (client) => {
        const contact = await client.query<{
          id: string;
          ctwa_clid: string;
          ctwa_source_id: string;
        }>(
          "SELECT id::text AS id,ctwa_clid,ctwa_source_id FROM public.contacts WHERE tenant_id=$1 AND provider_contact_id=$2",
          [dealers[0], providerContactId],
        );
        const touchpoints = await client.query<{
          provider_message_id: string;
          ctwa_clid: string;
          ad_id: string;
          campaign_id: string;
        }>(
          "SELECT provider_message_id,ctwa_clid,ad_id,campaign_id FROM public.marketing_touchpoints WHERE tenant_id=$1 ORDER BY provider_message_id",
          [dealers[0]],
        );
        const messages = await client.query<{ total: number }>(
          "SELECT COUNT(*)::int AS total FROM public.messages WHERE tenant_id=$1 AND direction='inbound'",
          [dealers[0]],
        );
        const foreign = await client.query(
          "SELECT id FROM public.marketing_touchpoints WHERE tenant_id=$1",
          [dealers[1]],
        );
        return {
          contact: contact.rows[0],
          touchpoints: touchpoints.rows,
          messages: messages.rows[0]?.total,
          foreign: foreign.rowCount,
        };
      });
      assert.equal(firstDealer.contact?.ctwa_clid, "click-A", "the initial source remains A");
      assert.equal(firstDealer.contact?.ctwa_source_id, "ad-A");
      assert.deepEqual(firstDealer.touchpoints, [
        {
          provider_message_id: "qa-018-A",
          ctwa_clid: "click-A",
          ad_id: "ad-A",
          campaign_id: "campaign-A",
        },
        {
          provider_message_id: "qa-018-B",
          ctwa_clid: "click-B",
          ad_id: "ad-B",
          campaign_id: "campaign-B",
        },
      ]);
      assert.equal(firstDealer.messages, 3, "the B retry adds neither a message nor a touchpoint");
      assert.equal(firstDealer.foreign, 0, "RLS hides the other dealer's source");
      const changed = await withTenant(runtimePool, dealers[0], (client) =>
        client.query(
          "UPDATE public.marketing_touchpoints SET ctwa_clid='altered' WHERE tenant_id=$1 RETURNING id",
          [dealers[0]],
        ),
      );
      assert.equal(changed.rowCount, 0, "runtime attribution history is append-only");
      const foreignMessage = await withTenant(runtimePool, dealers[1], (client) =>
        client.query<{
          contact_id: string;
          conversation_id: string;
          message_id: string;
        }>(
          `SELECT cv.contact_id::text,cv.id::text AS conversation_id,m.id::text AS message_id
         FROM public.messages m JOIN public.conversations cv ON cv.id=m.conversation_id
         WHERE m.tenant_id=$1 AND m.external_id='qa-018-X'`,
          [dealers[1]],
        ),
      );
      assert.ok(foreignMessage.rows[0]);
      await assert.rejects(
        () =>
          withTenant(runtimePool, dealers[0], (client) =>
            client.query(
              `INSERT INTO public.marketing_touchpoints
        (tenant_id,contact_id,conversation_id,message_id,provider_message_id,channel,ctwa_clid)
       VALUES ($1,$2,$3,$4,'qa-018-X','whatsapp','cross-dealer-click')`,
              [
                dealers[0],
                foreignMessage.rows[0]!.contact_id,
                foreignMessage.rows[0]!.conversation_id,
                foreignMessage.rows[0]!.message_id,
              ],
            ),
          ),
        /outside the tenant contact conversation/,
      );

      const complete = async (dealerIndex: number, sourceExternalId: string) =>
        withTenant(runtimePool, dealers[dealerIndex], async (client) => {
          const contact = await client.query<{ id: string }>(
            "SELECT id::text AS id FROM public.contacts WHERE tenant_id=$1 AND provider_contact_id=$2",
            [dealers[dealerIndex], providerContactId],
          );
          assert.ok(contact.rows[0]);
          const ledgerId = randomUUID();
          await client.query(
            `INSERT INTO public.objectives
          (id,tenant_id,contact_id,objective_type,answered,qualification_completed,qualification_completed_at)
         VALUES ($1,$2,$3,$4,true,true,now())`,
            [ledgerId, dealers[dealerIndex], contact.rows[0].id, `qa-m01-${ledgerId}`],
          );
          await signals.enqueueWithinTransaction(client, {
            tenantId: dealers[dealerIndex],
            providerContactId,
            ledgerEntryId: ledgerId,
            sourceExternalId,
          });
          const event = await client.query<{
            id: string;
            status: string;
            attribution_status: string;
            attribution_review_reason: string | null;
            source_message_id: string | null;
            touchpoint_id: string | null;
            payload_sent: { data: Array<{ user_data: { ctwa_clid?: string } }> };
          }>(
            "SELECT id::text AS id,status,attribution_status,attribution_review_reason,source_message_id::text,touchpoint_id::text,payload_sent FROM public.capi_events WHERE dealer_id=$1 AND event_id=$2",
            [dealers[dealerIndex], ledgerId],
          );
          assert.equal(event.rowCount, 1);
          return event.rows[0]!;
        });

      const fromB = await complete(0, "qa-018-B");
      assert.equal(fromB.status, "pending");
      assert.equal(fromB.attribution_status, "verified_click");
      assert.ok(fromB.source_message_id && fromB.touchpoint_id);
      assert.equal(fromB.payload_sent.data[0]?.user_data.ctwa_clid, "click-B");
      await withTenant(runtimePool, dealers[0], async (client) => {
        const source = await client.query<{ conversation_id: string }>(
          "SELECT conversation_id::text FROM public.messages WHERE tenant_id=$1 AND external_id='qa-018-B' LIMIT 1",
          [dealers[0]],
        );
        await client.query(
          `INSERT INTO public.messages
          (tenant_id,conversation_id,external_id,direction,sender_type,content,status)
         VALUES ($1,$2,'qa-018-B','inbound','client','Legacy duplicate','received')`,
          [dealers[0], source.rows[0]!.conversation_id],
        );
      });
      const ambiguous = await complete(0, "qa-018-B");
      assert.equal(ambiguous.status, "needs_attribution_review");
      assert.equal(ambiguous.attribution_review_reason, "source_ambiguous");
      assert.equal(ambiguous.payload_sent.data[0]?.user_data.ctwa_clid, undefined);

      const organic = await complete(0, "qa-018-organic");
      assert.equal(organic.status, "skipped_no_attribution");
      assert.equal(organic.attribution_status, "organic");
      assert.equal(organic.payload_sent.data[0]?.user_data.ctwa_clid, undefined);

      const foreignSource = await complete(1, "qa-018-B");
      assert.equal(foreignSource.status, "needs_attribution_review");
      assert.equal(foreignSource.attribution_review_reason, "source_message_missing");
      assert.equal(foreignSource.payload_sent.data[0]?.user_data.ctwa_clid, undefined);
      const ownSource = await complete(1, "qa-018-X");
      assert.equal(ownSource.payload_sent.data[0]?.user_data.ctwa_clid, "click-X");
      const legacyEventId = randomUUID();
      await withTenant(runtimePool, dealers[0], async (client) => {
        await client.query(
          `INSERT INTO public.objectives
          (id,tenant_id,contact_id,objective_type,answered,qualification_completed,qualification_completed_at)
         VALUES ($1,$2,$3,$4,true,true,now())`,
          [legacyEventId, dealers[0], firstDealer.contact!.id, `legacy-${legacyEventId}`],
        );
        await client.query(
          `INSERT INTO public.capi_events
          (dealer_id,contact_id,ledger_entry_id,event_name,event_id,event_time,payload_sent,status)
         VALUES ($1,$2,$3,'LeadSubmitted',$4,now(),$5::jsonb,'pending')`,
          [
            dealers[0],
            firstDealer.contact!.id,
            legacyEventId,
            legacyEventId,
            JSON.stringify({ data: [{ user_data: { ctwa_clid: "unsafe-legacy-click" } }] }),
          ],
        );
      });
      assert.equal(await signals.claimNextCapiEvent(dealers[0]), undefined);
      const legacy = await withTenant(runtimePool, dealers[0], (client) =>
        client.query<{ status: string; attribution_status: string }>(
          "SELECT status,attribution_status FROM public.capi_events WHERE dealer_id=$1 AND event_id=$2",
          [dealers[0], legacyEventId],
        ),
      );
      assert.deepEqual(legacy.rows[0], {
        status: "needs_attribution_review",
        attribution_status: "legacy_unverified",
      });
      await ensureQualificationSignalTables(fixturePool);
      await ensureMarketingAttribution(fixturePool);
      const reviewAfterMigration = await withTenant(runtimePool, dealers[1], (client) =>
        client.query<{ status: string }>(
          "SELECT status FROM public.capi_events WHERE dealer_id=$1 AND attribution_review_reason='source_message_missing'",
          [dealers[1]],
        ),
      );
      assert.equal(reviewAfterMigration.rows[0]?.status, "needs_attribution_review");

      const roles = ["admin", "user", "user"] as const;
      const tokens = users.map(() => randomBytes(24).toString("base64url"));
      for (const [index, userId] of users.entries()) {
        await fixturePool.query(
          "INSERT INTO public.app_users(id,email,display_name,account_type,status) VALUES($1,$2,$3,$4,'active')",
          [userId, `m01-review-${userId}@example.test`, `Reviewer ${index}`, roles[index]],
        );
        await fixturePool.query(
          "INSERT INTO public.app_sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '10 minutes')",
          [userId, createHash("sha256").update(tokens[index]!).digest("hex")],
        );
      }
      await fixturePool.query(
        "INSERT INTO public.user_tenant_memberships(user_id,tenant_id,role) VALUES($1,$2,'manager')",
        [users[1], dealers[0]],
      );
      await fixturePool.query(
        "INSERT INTO public.user_tenant_memberships(user_id,tenant_id,role) VALUES($1,$2,'advisor')",
        [users[2], dealers[0]],
      );
      const app = express();
      app.use("/auth", createAttributionReviewRoutes(runtimePool));
      server = app.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const base = `http://127.0.0.1:${address.port}/auth/dealers`;
      const request = (userIndex: number, dealerIndex: number, suffix = "", body?: object) =>
        fetch(`${base}/${dealers[dealerIndex]}/attribution/reviews${suffix}`, {
          method: body ? "POST" : "GET",
          headers: {
            cookie: `bdc_os_session=${tokens[userIndex]}`,
            ...(body ? { "content-type": "application/json" } : {}),
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
      assert.equal((await request(2, 0)).status, 403, "advisor cannot resolve attribution");
      assert.equal(
        (await request(1, 1)).status,
        403,
        "dealer manager cannot inspect another dealer",
      );
      const reviewsResponse = await request(1, 0);
      assert.equal(reviewsResponse.status, 200, await reviewsResponse.clone().text());
      const reviewList = (await reviewsResponse.json()) as {
        reviews: Array<{
          id: string;
          candidates: Array<{ id: string; providerMessageId: string }>;
        }>;
      };
      const review = reviewList.reviews.find((item) => item.id === ambiguous.id);
      assert.ok(review);
      const bCandidate = review.candidates.find((item) => item.providerMessageId === "qa-018-B");
      assert.ok(bCandidate);
      assert.equal(
        (
          await request(1, 0, `/${ambiguous.id}`, {
            decision: "click",
            touchpointId: ownSource.touchpoint_id,
            note: "Fuente de otro dealer",
          })
        ).status,
        400,
      );
      const confirmed = await request(1, 0, `/${ambiguous.id}`, {
        decision: "click",
        touchpointId: bCandidate.id,
        note: "Verifiqué el mensaje B y su anuncio.",
      });
      assert.equal(confirmed.status, 200, await confirmed.clone().text());
      const resolved = await withTenant(runtimePool, dealers[0], (client) =>
        client.query<{
          status: string;
          attribution_status: string;
          ctwa_clid: string;
        }>(
          "SELECT status,attribution_status,payload_sent #>> '{data,0,user_data,ctwa_clid}' AS ctwa_clid FROM public.capi_events WHERE dealer_id=$1 AND id=$2",
          [dealers[0], ambiguous.id],
        ),
      );
      assert.deepEqual(resolved.rows[0], {
        status: "pending",
        attribution_status: "human_reviewed_click",
        ctwa_clid: "click-B",
      });
      assert.equal(
        (
          await request(1, 0, `/${ambiguous.id}`, {
            decision: "organic",
            sourceMessageId: organic.source_message_id,
            note: "Segundo intento de revisión",
          })
        ).status,
        409,
      );
      const otherReviewsResponse = await request(0, 1);
      assert.equal(otherReviewsResponse.status, 200);
      const otherReviews = (await otherReviewsResponse.json()) as {
        reviews: Array<{
          id: string;
          messages: Array<{ id: string; externalId: string; hasAttribution: boolean }>;
        }>;
      };
      const otherReview = otherReviews.reviews.find((item) => item.id === foreignSource.id);
      assert.ok(otherReview);
      const organicMessage = otherReview.messages.find(
        (message) => message.externalId === "qa-018-organic-X",
      );
      assert.ok(organicMessage && !organicMessage.hasAttribution);
      assert.equal(
        (
          await request(0, 1, `/${foreignSource.id}`, {
            decision: "organic",
            sourceMessageId: ownSource.source_message_id,
            note: "El anuncio X no explica este hito.",
          })
        ).status,
        400,
      );
      const organicReview = await request(0, 1, `/${foreignSource.id}`, {
        decision: "organic",
        sourceMessageId: organicMessage.id,
        note: "No hay interacción publicitaria verificable.",
      });
      assert.equal(organicReview.status, 200, await organicReview.clone().text());
      const reviewedOrganic = await withTenant(runtimePool, dealers[1], (client) =>
        client.query<{ status: string }>(
          "SELECT status FROM public.capi_events WHERE dealer_id=$1 AND id=$2",
          [dealers[1], foreignSource.id],
        ),
      );
      assert.equal(reviewedOrganic.rows[0]?.status, "skipped_no_attribution");
    } finally {
      if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
      for (const dealerId of dealers)
        await fixturePool.query("DELETE FROM public.tenants WHERE dealer_id=$1", [dealerId]);
      for (const userId of users)
        await fixturePool.query("DELETE FROM public.app_users WHERE id=$1", [userId]);
      await runtimePool.end();
      await fixturePool.end();
    }
  },
);
