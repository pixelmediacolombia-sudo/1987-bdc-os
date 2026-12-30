import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Pool } from "pg";
import { Aes256GcmTokenCryptor } from "@/modules/security/infrastructure/aes256-gcm-token.cryptor";
import { PostgresCommercialSignalDeliveryRepository } from "./postgres-commercial-signal-delivery.repository";
import { PostgresQualificationSignalRepository } from "./postgres-qualification-signal.repository";
import { CommercialSignalWorker } from "@/modules/control/infrastructure/commercial-signal.worker";
import {
  QualificationDeliveryError,
  type MetaCapiProvider,
} from "@/modules/control/infrastructure/meta-capi.provider";

const enabled = process.env.COMMERCIAL_DIRECT_E2E === "1";

test(
  "PO-M04-H sends only the direct dealer with a stable event ID and recoverable retry",
  { skip: !enabled },
  async () => {
    const url = process.env.DATABASE_URL;
    if (!url || !url.includes("po_m02_qa_") || process.env.PGSSL !== "false") {
      throw new Error("PO-M04-H E2E requires the isolated local QA database");
    }
    const owner = new Pool({ connectionString: url });
    const runtime = new Pool({ connectionString: url, options: "-c role=bdc" });
    const cryptor = new Aes256GcmTokenCryptor(
      "synthetic PO-M04-H secret with more than thirty two bytes",
    );
    const tenants = [randomUUID(), randomUUID()];
    const contacts = tenants.map(() => randomUUID());
    const conversations = tenants.map(() => randomUUID());
    const messages = tenants.map(() => randomUUID());
    const touchpoints = tenants.map(() => randomUUID());
    const opportunities = tenants.map(() => randomUUID());
    const signals = tenants.map(() => randomUUID());
    const objective = randomUUID();
    const direct = new PostgresCommercialSignalDeliveryRepository(runtime);
    const legacy = new PostgresQualificationSignalRepository(runtime);
    const calls: Array<{
      datasetId: string;
      accessToken: string;
      eventId: string;
      payload: unknown;
    }> = [];
    const provider = {
      send: async (input: {
        datasetId: string;
        accessToken: string;
        payload: { data: Array<{ event_id: string }> };
      }) => {
        calls.push({
          datasetId: input.datasetId,
          accessToken: input.accessToken,
          eventId: input.payload.data[0]!.event_id,
          payload: input.payload,
        });
        if (calls.length === 1) throw new QualificationDeliveryError("synthetic rate limit", 429);
        return { fbtraceId: "qa-meta-ack" };
      },
    } as unknown as MetaCapiProvider;
    const worker = new CommercialSignalWorker(
      {
        listDealerIds: async () => tenants,
        claimNext: (dealerId) => direct.claimNext(dealerId),
        markSent: (delivery, ack) => direct.markSent(delivery, ack),
        markFailure: (delivery, error, retryable) => direct.markFailure(delivery, error, retryable),
      },
      provider,
      cryptor,
      "test",
    );
    try {
      // Only this disposable QA database removes the activation constraint. Product migrations keep it locked.
      await owner.query(
        "ALTER TABLE public.commercial_signal_routes DROP CONSTRAINT IF EXISTS commercial_signal_routes_delivery_enabled_check",
      );
      for (const [index, tenantId] of tenants.entries()) {
        const client = await owner.connect();
        try {
          await client.query("BEGIN");
          await client.query("SELECT set_config('app.tenant_id',$1,true)", [tenantId]);
          await client.query(
            `INSERT INTO public.tenants (dealer_id,dealer_name,timezone,policy_version,status,sofia_enabled,
             qualification_flow_enabled,qualification_signal_enabled,meta_capi_enabled,meta_dataset_id,encrypted_meta_access_token)
           VALUES ($1,$2,'America/Bogota','shared_dealer_v1','active',false,false,true,true,$3,$4)`,
            [
              tenantId,
              `PO-M04 QA ${index}`,
              `qa-dataset-${index}`,
              cryptor.encrypt(`qa-token-${index}`),
            ],
          );
          await client.query(
            `INSERT INTO public.contacts (id,tenant_id,provider_contact_id,display_name,phone,preferred_language,consent_state)
           VALUES ($1,$2,$3,'QA buyer','+1 571 555 0134','es','granted')`,
            [contacts[index], tenantId, `po-m04:${contacts[index]}`],
          );
          await client.query(
            `INSERT INTO public.conversations (id,tenant_id,contact_id,provider_conversation_id,channel)
           VALUES ($1,$2,$3,$4,'whatsapp')`,
            [conversations[index], tenantId, contacts[index], `po-m04:${conversations[index]}`],
          );
          await client.query(
            `INSERT INTO public.messages (id,tenant_id,conversation_id,external_id,direction,sender_type,content,status)
           VALUES ($1,$2,$3,$4,'inbound','client','QA vehicle request','received')`,
            [messages[index], tenantId, conversations[index], `po-m04:${messages[index]}`],
          );
          await client.query(
            `INSERT INTO public.marketing_touchpoints
             (id,tenant_id,contact_id,conversation_id,message_id,provider_message_id,channel,ctwa_clid)
           VALUES ($1,$2,$3,$4,$5,$6,'whatsapp',$7)`,
            [
              touchpoints[index],
              tenantId,
              contacts[index],
              conversations[index],
              messages[index],
              `po-m04:${messages[index]}`,
              `qa-click-${index}`,
            ],
          );
          await client.query(
            `INSERT INTO public.opportunities (id,tenant_id,contact_id,title,contact_name,amount_cents,stage)
           VALUES ($1,$2,$3,'QA vehicle','QA buyer',0,'working')`,
            [opportunities[index], tenantId, contacts[index]],
          );
          await client.query(
            `INSERT INTO public.commercial_qualification
             (tenant_id,contact_id,status,reason_code,rule_version,policy_version,source_message_id,
              specific_request,purchase_window,intent_confirmed,contact_reachable,revision)
           VALUES ($1,$2,'ready_to_advance','bdc_confirmed','commercial_qualification_v1',
             'shared_dealer_v1',$3,'QA vehicle','this_month',true,true,1)`,
            [tenantId, contacts[index], messages[index]],
          );
          await client.query(
            `INSERT INTO public.commercial_signal_ledger
             (id,tenant_id,opportunity_id,contact_id,source_message_id,touchpoint_id,status,reason_code,
              rule_version,qualification_revision,channel)
           VALUES ($1,$2,$3,$4,$5,$6,'compared','eligible_for_comparison','commercial_signal_v1',1,'whatsapp')`,
            [
              signals[index],
              tenantId,
              opportunities[index],
              contacts[index],
              messages[index],
              touchpoints[index],
            ],
          );
          await client.query(
            `INSERT INTO public.commercial_signal_routes
             (tenant_id,channel,event_name,selected_emitter,delivery_enabled,version)
           VALUES ($1,'whatsapp','LeadSubmitted',$2,true,1)`,
            [tenantId, index === 0 ? "ghl" : "hgs_direct"],
          );
          if (index === 1) {
            await client.query(
              `INSERT INTO public.objectives (id,tenant_id,contact_id,objective_type,answered,qualification_completed,qualification_completed_at)
             VALUES ($1,$2,$3,'budget',true,true,now())`,
              [objective, tenantId, contacts[index]],
            );
            await legacy.enqueueWithinTransaction(client, {
              tenantId,
              providerContactId: `po-m04:${contacts[index]}`,
              ledgerEntryId: objective,
              sourceExternalId: `po-m04:${messages[index]}`,
            });
            assert.equal(
              (
                await client.query("SELECT 1 FROM public.capi_events WHERE dealer_id=$1", [
                  tenantId,
                ])
              ).rowCount,
              0,
              "legacy objective outbox must not enqueue under an active commercial route",
            );
          }
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        } finally {
          client.release();
        }
      }
      assert.equal(
        await direct.claimNext(tenants[0]!),
        undefined,
        "GHL dealer never enters the HGS direct worker",
      );
      await worker.runOnce();
      assert.equal(calls.length, 1);
      assert.deepEqual(
        [calls[0]!.datasetId, calls[0]!.accessToken, calls[0]!.eventId],
        ["qa-dataset-1", "qa-token-1", signals[1]],
      );
      assert.doesNotMatch(JSON.stringify(calls[0]!.payload), /QA vehicle request|qa-token|571 555/);
      const fixture = await owner.connect();
      try {
        await fixture.query("BEGIN");
        await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenants[1]]);
        const failed = (
          await fixture.query<{
            delivery_attempts: number;
            status: string;
            emitter: string;
            route_version: number;
          }>(
            "SELECT delivery_attempts,status,emitter,route_version FROM public.commercial_signal_ledger WHERE id=$1",
            [signals[1]],
          )
        ).rows[0]!;
        assert.deepEqual(
          [failed.delivery_attempts, failed.status, failed.emitter, failed.route_version],
          [1, "compared", "hgs_direct", 1],
        );
        await fixture.query(
          "UPDATE public.commercial_signal_ledger SET next_attempt_at=now() WHERE id=$1",
          [signals[1]],
        );
        await fixture.query("COMMIT");
      } catch (error) {
        await fixture.query("ROLLBACK");
        throw error;
      } finally {
        fixture.release();
      }
      await worker.runOnce();
      await worker.runOnce();
      assert.deepEqual(
        calls.map((call) => call.eventId),
        [signals[1], signals[1]],
        "retry keeps the event ID",
      );
      const verify = await owner.connect();
      try {
        await verify.query("BEGIN");
        await verify.query("SELECT set_config('app.tenant_id',$1,true)", [tenants[1]]);
        const sent = (
          await verify.query<{
            status: string;
            provider_ack_id: string;
            delivery_attempts: number;
            claim_token: string | null;
          }>(
            "SELECT status,provider_ack_id,delivery_attempts,claim_token FROM public.commercial_signal_ledger WHERE id=$1",
            [signals[1]],
          )
        ).rows[0]!;
        assert.deepEqual(
          [sent.status, sent.provider_ack_id, sent.delivery_attempts, sent.claim_token],
          ["sent", "qa-meta-ack", 2, null],
        );
        await verify.query("COMMIT");
      } catch (error) {
        await verify.query("ROLLBACK");
        throw error;
      } finally {
        verify.release();
      }
      const duplicateOpportunity = randomUUID();
      await owner.query(
        `INSERT INTO public.opportunities (id,tenant_id,contact_id,title,contact_name,stage)
         VALUES ($1,$2,$3,'QA duplicate source','QA buyer','working')`,
        [duplicateOpportunity, tenants[1], contacts[1]],
      );
      await owner.query(
        `INSERT INTO public.commercial_signal_ledger
          (tenant_id,opportunity_id,contact_id,source_message_id,touchpoint_id,status,
           reason_code,rule_version,qualification_revision,channel)
         VALUES ($1,$2,$3,$4,$5,'compared','eligible_for_comparison','commercial_signal_v1',1,'whatsapp')`,
        [tenants[1], duplicateOpportunity, contacts[1], messages[1], touchpoints[1]],
      );
      assert.deepEqual(
        await Promise.all([direct.claimNext(tenants[1]!), direct.claimNext(tenants[1]!)]),
        [undefined, undefined],
        "A second opportunity cannot resend the same source conversion",
      );
      const staleToken = randomUUID();
      await owner.query(
        `UPDATE public.commercial_signal_ledger SET status='compared',
          claim_token=$2,claimed_at=now()-interval '2 minutes',provider_ack_id=NULL,delivered_at=NULL
         WHERE id=$1`,
        [signals[1], staleToken],
      );
      assert.equal(
        await direct.claimNext(tenants[1]!),
        undefined,
        "An expired claim never resends",
      );
      const quarantined = (
        await owner.query(
          "SELECT status,delivery_error,delivery_attempts FROM public.commercial_signal_ledger WHERE id=$1",
          [signals[1]],
        )
      ).rows[0];
      assert.deepEqual(quarantined, {
        status: "failed",
        delivery_error: "delivery_outcome_unknown",
        delivery_attempts: 2,
      });
      await worker.runOnce();
      assert.equal(calls.length, 2, "Quarantined outcome cannot create a third conversion");
      assert.equal(
        await direct.markSent(
          {
            id: signals[1]!,
            dealerId: tenants[1]!,
            claimToken: staleToken,
            datasetId: "qa-dataset-1",
            encryptedAccessToken: "unused",
            payload: calls[1]!.payload as any,
          },
          "late-ack",
        ),
        false,
        "Late acknowledgments do not overwrite reconciliation state",
      );
    } finally {
      await runtime.end();
      await owner.end();
    }
  },
);
