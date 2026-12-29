import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Pool } from "pg";
import { PostgresQualificationSignalRepository } from "@/modules/control/infrastructure/persistence/postgres/postgres-qualification-signal.repository";
import { QualificationSignalWorker } from "@/modules/control/infrastructure/qualification-signal.worker";
import type { MetaCapiProvider } from "@/modules/control/infrastructure/meta-capi.provider";
import { Aes256GcmTokenCryptor } from "@/modules/security/infrastructure/aes256-gcm-token.cryptor";

const enabled = process.env.CAPI_LOCAL_E2E === "1";

test(
  "local CAPI completion persists and delivers only enabled dealer events",
  { skip: !enabled },
  async () => {
    const fixtureUrl = process.env.DATABASE_MIGRATION_URL;
    const runtimeUrl = process.env.DATABASE_URL;
    if (!fixtureUrl || !runtimeUrl || process.env.PGSSL !== "false") {
      throw new Error("This test requires the local Docker PostgreSQL URLs with PGSSL=false");
    }

    const fixturePool = new Pool({ connectionString: fixtureUrl });
    const runtimePool = new Pool({ connectionString: runtimeUrl });
    const fixture = await fixturePool.connect();
    const cryptor = new Aes256GcmTokenCryptor(
      "synthetic CAPI local test encryption key with thirty two bytes",
    );
    const tenantIds = [randomUUID(), randomUUID(), randomUUID()];
    const contactIds = tenantIds.map(() => randomUUID());
    const ledgerIds = tenantIds.map(() => randomUUID());
    const conversationIds = tenantIds.map(() => randomUUID());
    const messageIds = tenantIds.map(() => randomUUID());
    const touchpointIds = tenantIds.map(() => randomUUID());
    const datasets = tenantIds.map((_, index) => `local-capi-dataset-${index + 1}`);
    const secrets = tenantIds.map((_, index) => `local-capi-secret-${index + 1}`);
    const repository = new PostgresQualificationSignalRepository(runtimePool);
    const calls: Array<{ datasetId: string; accessToken: string; eventId: string }> = [];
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
        });
        return { fbtraceId: `local-capi-trace-${calls.length}` };
      },
    } as unknown as MetaCapiProvider;
    const worker = new QualificationSignalWorker(
      {
        listDealerIds: async () => tenantIds,
        claimNextCapiEvent: (dealerId) => repository.claimNextCapiEvent(dealerId),
        markCapiSent: (eventId, dealerId, traceId) =>
          repository.markCapiSent(eventId, dealerId, traceId),
        markCapiFailure: (input) => repository.markCapiFailure(input),
      },
      provider,
      cryptor,
      "test",
    );

    try {
      for (const [index, tenantId] of tenantIds.entries()) {
        await fixture.query("BEGIN");
        try {
          await fixture.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
          await fixture.query(
            `INSERT INTO public.tenants
           (dealer_id, dealer_name, timezone, policy_version, status, sofia_enabled,
            qualification_flow_enabled, qualification_signal_enabled, meta_capi_enabled,
            meta_dataset_id, encrypted_meta_access_token)
           VALUES ($1, $2, 'America/Bogota', 'shared_dealer_v1', 'active', false,
                   false, true, $3, $4, $5)`,
            [
              tenantId,
              `CAPI local test ${index + 1}`,
              index !== 2,
              datasets[index],
              cryptor.encrypt(secrets[index]!),
            ],
          );
          await fixture.query(
            `INSERT INTO public.contacts
           (id, tenant_id, provider_contact_id, display_name, phone, preferred_language, consent_state, ctwa_clid)
           VALUES ($1, $2, $3, 'Synthetic CAPI contact', '+1 555 0104', 'es', 'unknown', $4)`,
            [
              contactIds[index],
              tenantId,
              `capi-local:${contactIds[index]}`,
              `local-click-${index + 1}`,
            ],
          );
          await fixture.query(
            `INSERT INTO public.objectives
           (id, tenant_id, contact_id, objective_type, answered, qualification_completed, qualification_completed_at)
           VALUES ($1, $2, $3, 'budget', true, true, now())`,
            [ledgerIds[index], tenantId, contactIds[index]],
          );
          await fixture.query(
            `INSERT INTO public.conversations (id,tenant_id,contact_id,provider_conversation_id,channel)
           VALUES ($1,$2,$3,$4,'whatsapp')`,
            [conversationIds[index], tenantId, contactIds[index], `capi-conversation-${index}`],
          );
          await fixture.query(
            `INSERT INTO public.messages (id,tenant_id,conversation_id,external_id,direction,sender_type,content,status)
           VALUES ($1,$2,$3,$4,'inbound','client','Synthetic source','received')`,
            [messageIds[index], tenantId, conversationIds[index], `capi-source-${index}`],
          );
          await fixture.query(
            `INSERT INTO public.marketing_touchpoints
           (id,tenant_id,contact_id,conversation_id,message_id,provider_message_id,channel,ctwa_clid,ad_id)
           VALUES ($1,$2,$3,$4,$5,$6,'whatsapp',$7,$8)`,
            [
              touchpointIds[index],
              tenantId,
              contactIds[index],
              conversationIds[index],
              messageIds[index],
              `capi-source-${index}`,
              `local-click-${index + 1}`,
              `local-ad-${index + 1}`,
            ],
          );
          await fixture.query(
            `INSERT INTO public.commercial_qualification
            (tenant_id,contact_id,status,reason_code,rule_version,policy_version,source_message_id,
             specific_request,purchase_window,intent_confirmed,contact_reachable,revision)
           VALUES ($1,$2,'ready_to_advance','bdc_confirmed','commercial_qualification_v1',
                   'shared_dealer_v1',$3,'Synthetic vehicle request','this_month',true,true,1)`,
            [tenantId, contactIds[index], messageIds[index]],
          );
          await repository.enqueueWithinTransaction(fixture, {
            tenantId,
            providerContactId: `capi-local:${contactIds[index]}`,
            ledgerEntryId: ledgerIds[index]!,
            sourceExternalId: `capi-source-${index}`,
          });
          await fixture.query("COMMIT");
        } catch (error) {
          await fixture.query("ROLLBACK");
          throw error;
        }
      }

      const routed = await repository.listDealerIds();
      assert.ok(
        tenantIds.every((id) => routed.includes(id)),
        "all synthetic tenants must be registered for processing",
      );
      await worker.runOnce();
      await worker.runOnce();
      assert.deepEqual(
        calls,
        [0, 1].map((index) => ({
          datasetId: datasets[index],
          accessToken: secrets[index],
          eventId: ledgerIds[index],
        })),
        "the disabled dealer must not send and a second worker cycle must not duplicate delivery",
      );

      for (const [index, tenantId] of tenantIds.entries()) {
        await fixture.query("BEGIN");
        try {
          await fixture.query("SET LOCAL ROLE bdc");
          await fixture.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
          const result = await fixture.query<{
            status: string;
            attempts: number;
            fbtrace_id: string | null;
            last_error: string | null;
          }>(
            "SELECT status, attempts, fbtrace_id, last_error FROM public.capi_events WHERE dealer_id = $1 AND event_id = $2",
            [tenantId, ledgerIds[index]],
          );
          assert.equal(result.rows.length, 1);
          assert.equal(
            result.rows[0]!.status,
            index === 2 ? "pending" : "sent",
            result.rows[0]!.last_error ?? "CAPI status mismatch",
          );
          assert.equal(result.rows[0]!.attempts, 0);
          assert.equal(
            result.rows[0]!.fbtrace_id,
            index === 2 ? null : `local-capi-trace-${index + 1}`,
          );
          const foreign = await fixture.query(
            "SELECT 1 FROM public.capi_events WHERE dealer_id = $1",
            [tenantIds[(index + 1) % 3]],
          );
          assert.equal(foreign.rowCount, 0, "RLS must hide another dealer's event");
          await fixture.query("COMMIT");
        } catch (error) {
          await fixture.query("ROLLBACK");
          throw error;
        }
      }
    } finally {
      await worker.stop();
      for (const tenantId of tenantIds) {
        await fixture.query("BEGIN");
        try {
          await fixture.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
          await fixture.query("DELETE FROM public.commercial_qualification WHERE tenant_id = $1", [
            tenantId,
          ]);
          await fixture.query("DELETE FROM public.tenants WHERE dealer_id = $1", [tenantId]);
          await fixture.query("COMMIT");
        } catch (error) {
          await fixture.query("ROLLBACK");
          throw error;
        }
      }
      fixture.release();
      await runtimePool.end();
      await fixturePool.end();
    }
  },
);
