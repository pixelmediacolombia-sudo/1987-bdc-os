import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import express from "express";
import { Pool } from "pg";
import { ensureCommercialSignalReconciliation } from "./commercial-signal-reconciliation.migration";
import { ensureRuntimeRolePrivileges } from "@/infrastructure/database/runtime-role.migration";
import { withTenantSnapshot } from "@/features/identity/infrastructure/persistence/postgres/tenant-transaction";
import { createCommercialSignalRoutesRouter } from "@/modules/control/presentation/http/commercial-signal-routes.routes";
import { PostgresCommercialSignalDeliveryRepository } from "./postgres-commercial-signal-delivery.repository";
import { PostgresQualificationSignalRepository } from "./postgres-qualification-signal.repository";

test(
  "APX-G08 local reconciliation, preparation and return preserve identity without delivery",
  {
    skip: process.env.COMMERCIAL_OPERATIONS_E2E !== "1",
  },
  async (t) => {
    const url = new URL(process.env.DATABASE_URL ?? "");
    if (
      !/^\/po_m02_qa_g08_checks_[a-z0-9_]+$/.test(url.pathname) ||
      !["postgres", "localhost", "127.0.0.1"].includes(url.hostname) ||
      process.env.PGSSL !== "false"
    ) {
      throw new Error("Operations checks require their own isolated local database");
    }
    const owner = new Pool({ connectionString: url.toString() });
    const runtime = new Pool({ connectionString: url.toString(), options: "-c role=bdc" });
    const sourceUrl = new URL(url);
    sourceUrl.pathname = "/bdc_os_local";
    const source = new Pool({ connectionString: sourceUrl.toString() });
    const dealer = "240cfecd-e850-47e6-b426-c15910375bb9";
    const otherDealer = randomUUID();
    const identities = (
      await source.query<{ id: string; email: string; display_name: string; account_type: string }>(
        `SELECT id::text,email,display_name,account_type FROM public.app_users
     WHERE status='active' AND (email=ANY($1::text[]) OR account_type='admin') ORDER BY created_at`,
        [["qa.meta.gestor@hgs.test", "qa.meta.asesor@hgs.test"]],
      )
    ).rows;
    await source.end();
    const manager = identities.find((row) => row.email === "qa.meta.gestor@hgs.test");
    const advisor = identities.find((row) => row.email === "qa.meta.asesor@hgs.test");
    const admin = identities.find((row) => row.account_type === "admin");
    assert.ok(
      manager && advisor && admin,
      "Reuse the existing QA identities and global administrator",
    );
    const tokens = {
      manager: randomBytes(32).toString("base64url"),
      advisor: randomBytes(32).toString("base64url"),
      admin: randomBytes(32).toString("base64url"),
    };
    let server: ReturnType<express.Application["listen"]> | undefined;

    const fixture = async (
      kind: "commercial" | "legacy",
      channel: "whatsapp" | "instagram",
      qa: boolean,
      status: string,
      error: string | null = null,
      attempted = false,
    ) => {
      const ids = {
        contact: randomUUID(),
        conversation: randomUUID(),
        message: randomUUID(),
        touchpoint: randomUUID(),
        opportunity: randomUUID(),
        record: randomUUID(),
        objective: randomUUID(),
      };
      const client = await owner.connect();
      try {
        await client.query("BEGIN");
        await client.query(
          "SELECT set_config('app.tenant_id',$1,true),set_config('app.history_import','true',true)",
          [dealer],
        );
        await client.query(
          `INSERT INTO public.contacts (id,tenant_id,provider_contact_id,display_name,phone,preferred_language,consent_state)
         VALUES ($1,$2,$3,$4,'+1 555 0100','es','granted')`,
          [
            ids.contact,
            dealer,
            `${qa ? "qa-g08-review:" : "local-checks:"}${ids.contact}`,
            `Comprobación ${kind} ${status}`,
          ],
        );
        await client.query(
          "INSERT INTO public.conversations(id,tenant_id,contact_id,provider_conversation_id,channel,assigned_user_id) VALUES ($1,$2,$3,$4,$5,$6)",
          [
            ids.conversation,
            dealer,
            ids.contact,
            `local-checks:${ids.conversation}`,
            channel,
            advisor.id,
          ],
        );
        await client.query(
          "INSERT INTO public.messages(id,tenant_id,conversation_id,external_id,direction,sender_type,content,status) VALUES ($1,$2,$3,$4,'inbound','client','Mensaje sintético de comprobación local','received')",
          [ids.message, dealer, ids.conversation, `local-checks:${ids.message}`],
        );
        await client.query(
          "INSERT INTO public.marketing_touchpoints(id,tenant_id,contact_id,conversation_id,message_id,provider_message_id,channel,provenance,ad_id,ctwa_clid) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'anuncio B QA','click-local')",
          [
            ids.touchpoint,
            dealer,
            ids.contact,
            ids.conversation,
            ids.message,
            `local-checks:${ids.message}`,
            channel,
            qa ? "qa_local" : "meta_referral",
          ],
        );
        await client.query(
          "INSERT INTO public.opportunities(id,tenant_id,contact_id,title,contact_name,stage,assigned_user_id) VALUES ($1,$2,$3,$4,'Comprador sintético','working',$5)",
          [ids.opportunity, dealer, ids.contact, `Evento ${kind} ${ids.record}`, advisor.id],
        );
        await client.query(
          `INSERT INTO public.commercial_qualification (tenant_id,contact_id,status,reason_code,rule_version,policy_version,source_message_id,specific_request,purchase_window,intent_confirmed,contact_reachable,revision)
        VALUES ($1,$2,'ready_to_advance','bdc_confirmed','commercial_qualification_v1','shared_dealer_v1',$3,'Alternativa QA','this_month',true,true,1)`,
          [dealer, ids.contact, ids.message],
        );
        if (kind === "commercial") {
          await client.query(
            `INSERT INTO public.commercial_signal_ledger
          (id,tenant_id,opportunity_id,contact_id,source_message_id,touchpoint_id,status,reason_code,rule_version,channel,emitter,delivery_attempts,provider_ack_id,delivered_at,delivery_error)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'commercial_signal_v1',$9,'hgs_direct',$10,$11,CASE WHEN $7='sent' THEN now() END,$12)`,
            [
              ids.record,
              dealer,
              ids.opportunity,
              ids.contact,
              ids.message,
              ids.touchpoint,
              status,
              qa ? "apx_g08_qa" : "eligible_for_comparison",
              channel,
              attempted ? 1 : 0,
              status === "sent" ? "recorded-local-receipt" : null,
              error,
            ],
          );
        } else {
          await client.query(
            "INSERT INTO public.objectives(id,tenant_id,contact_id,objective_type,answered,qualification_completed,qualification_completed_at) VALUES ($1,$2,$3,'budget',true,true,now())",
            [ids.objective, dealer, ids.contact],
          );
          await client.query(
            `INSERT INTO public.capi_events
          (id,dealer_id,contact_id,ledger_entry_id,event_name,event_id,event_time,payload_sent,status,attempts,last_error,fbtrace_id,source_message_id,touchpoint_id,attribution_status)
          VALUES ($1::uuid,$2,$3,$4,'LeadSubmitted',$1::text,now(),'{}'::jsonb,$5,$6,$7,$8,$9,$10,'verified_click')`,
            [
              ids.record,
              dealer,
              ids.contact,
              ids.objective,
              status,
              attempted ? 1 : 0,
              error,
              status === "sent" ? "recorded-legacy-receipt" : null,
              ids.message,
              ids.touchpoint,
            ],
          );
        }
        await client.query("COMMIT");
        return ids;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    };

    try {
      await ensureCommercialSignalReconciliation(owner);
      await ensureRuntimeRolePrivileges(owner);
      for (const user of [manager, advisor, admin]) {
        await owner.query(
          "INSERT INTO public.app_users(id,email,display_name,account_type,status) VALUES ($1,$2,$3,$4,'active')",
          [user.id, user.email, user.display_name, user.account_type],
        );
      }
      for (const tenant of [dealer, otherDealer]) {
        await owner.query(
          `INSERT INTO public.tenants(dealer_id,dealer_name,timezone,policy_version,status,sofia_enabled,qualification_signal_enabled,meta_capi_enabled,meta_dataset_id,encrypted_meta_access_token)
        VALUES ($1,'QA comprobaciones aisladas','America/Bogota','shared_dealer_v1','active',false,true,true,'local-dataset','local-only-placeholder')`,
          [tenant],
        );
      }
      await owner.query(
        "INSERT INTO public.user_tenant_memberships(user_id,tenant_id,role) VALUES ($1,$3,'manager'),($2,$3,'advisor')",
        [manager.id, advisor.id, dealer],
      );
      for (const [role, user] of [
        ["manager", manager],
        ["advisor", advisor],
        ["admin", admin],
      ] as const) {
        await owner.query(
          "INSERT INTO public.app_sessions(user_id,token_hash,expires_at) VALUES ($1,$2,now()+interval '30 minutes')",
          [user.id, createHash("sha256").update(tokens[role]).digest("hex")],
        );
      }
      const app = express();
      app.use(express.json());
      app.use("/auth", createCommercialSignalRoutesRouter(runtime));
      server = app.listen(0, "127.0.0.1");
      await new Promise<void>((resolve) => server!.once("listening", resolve));
      const port = (server.address() as { port: number }).port;
      const request = async (
        path: string,
        method = "GET",
        body?: unknown,
        role: keyof typeof tokens | "none" = "manager",
      ) => {
        const response = await fetch(
          `http://127.0.0.1:${port}/auth/commercial-signal-routes${path}`,
          {
            method,
            headers: {
              ...(role === "none" ? {} : { cookie: `bdc_os_session=${tokens[role]}` }),
              ...(body ? { "content-type": "application/json" } : {}),
            },
            ...(body ? { body: JSON.stringify(body) } : {}),
          },
        );
        return { status: response.status, body: (await response.json()) as any };
      };
      const choice = (
        emitter: string,
        version: number,
        channel = "whatsapp",
        dealerId = dealer,
      ) => ({ dealerId, channel, emitter, expectedVersion: version });
      const list = () => request(`/reconciliation?dealerId=${dealer}&channel=whatsapp`);
      const review = async (
        source: string,
        id: string,
        outcome: string,
        reference: string,
        role: keyof typeof tokens = "manager",
      ) => {
        const row = (await list()).body.items.find(
          (item: any) => item.recordId === id && item.source === source,
        );
        assert.ok(row, "Owned review fixture must remain visible");
        return request(
          "/reconciliation",
          "POST",
          {
            dealerId: dealer,
            channel: "whatsapp",
            source,
            recordId: id,
            expectedFingerprint: row.fingerprint,
            expectedReviewId: row.review?.id ?? null,
            outcome,
            reference,
            note: "Evidencia sintética controlada para esta comprobación local.",
            confirm: true,
          },
          role,
        );
      };

      await t.test(
        "Only manager/global admin access review/history/return; advisor and foreign dealer are denied",
        async () => {
          assert.equal(
            (await request(`?dealerId=${dealer}`, "GET", undefined, "none")).status,
            401,
          );
          for (const path of [
            `/reconciliation?dealerId=${dealer}&channel=whatsapp`,
            `/history?dealerId=${dealer}&channel=whatsapp`,
          ]) {
            assert.equal((await request(path, "GET", undefined, "advisor")).status, 403);
          }
          assert.equal(
            (await request(`/history?dealerId=${otherDealer}&channel=whatsapp`)).status,
            403,
          );
          assert.equal(
            (
              await request(
                `/history?dealerId=${otherDealer}&channel=whatsapp`,
                "GET",
                undefined,
                "admin",
              )
            ).status,
            200,
          );
          assert.equal((await request("", "PUT", choice("ghl", 0))).status, 200);
          assert.equal((await request("", "PUT", choice("ghl", 0), "advisor")).status, 403);
          assert.equal(
            (await request(`/reconciliation?dealerId=${dealer}&channel=whatsapp&offset=-1`)).status,
            400,
          );
          assert.equal(
            (
              await request(
                "/reconciliation",
                "POST",
                { dealerId: dealer, channel: "whatsapp" },
                "advisor",
              )
            ).status,
            403,
          );
          assert.equal(
            (
              await request(
                `/history/${randomUUID()}/rollback`,
                "POST",
                {
                  dealerId: dealer,
                  channel: "whatsapp",
                  expectedVersion: 1,
                  note: "Ensayo sin permisos de asesor",
                  confirm: true,
                },
                "advisor",
              )
            ).status,
            403,
          );
        },
      );

      const qaUnknown = await fixture(
        "commercial",
        "whatsapp",
        true,
        "failed",
        "delivery_outcome_unknown",
        true,
      );
      const pending = await fixture("commercial", "whatsapp", false, "compared");
      const legacyPending = await fixture("legacy", "whatsapp", false, "pending");
      const legacySent = await fixture("legacy", "whatsapp", false, "sent", null, true);
      const originalEvents = (
        await owner.query(
          "SELECT id::text,emitter,provider_ack_id,status FROM public.commercial_signal_ledger WHERE tenant_id=$1 ORDER BY id",
          [dealer],
        )
      ).rows;

      await t.test(
        "Pending and previously sent legacy events block preparation; malformed evidence makes no writes",
        async () => {
          const preview = await request("/preview", "POST", choice("hgs_direct", 1));
          assert.deepEqual(preview.body.blockers, [
            "commercial_signals_unresolved",
            "legacy_capi_unresolved",
            "legacy_capi_sent_requires_reconciliation",
          ]);
          assert.equal((await request("", "PUT", choice("hgs_direct", 1))).status, 422);
          const row = (await list()).body.items[0];
          assert.equal(
            (
              await request("/reconciliation", "POST", {
                dealerId: dealer,
                channel: "whatsapp",
                source: row.source,
                recordId: row.recordId,
                expectedFingerprint: row.fingerprint,
                expectedReviewId: row.review?.id ?? null,
                outcome: "delivered",
                reference: "fake-receipt",
                note: "Intento de inventar un acuse real",
                confirm: true,
              })
            ).status,
            422,
          );
          assert.equal(
            Number(
              (await owner.query("SELECT count(*) FROM public.commercial_signal_reconciliations"))
                .rows[0].count,
            ),
            0,
          );
        },
      );

      await t.test(
        "Synthetic review is explicit and idempotent; unattempted and recorded-receipt paths need matching evidence",
        async () => {
          assert.equal(
            (await review("commercial", qaUnknown.record, "not_delivered", "not-a-qa-reference"))
              .status,
            422,
          );
          assert.equal(
            (
              await review(
                "commercial",
                qaUnknown.record,
                "not_delivered",
                "qa:synthetic-not-delivered",
              )
            ).status,
            200,
          );
          assert.equal(
            (
              await review(
                "commercial",
                qaUnknown.record,
                "not_delivered",
                "qa:synthetic-not-delivered",
              )
            ).body.replayed,
            true,
          );
          assert.equal(
            (await review("commercial", pending.record, "not_delivered", "ticket:never-attempted"))
              .status,
            200,
          );
          assert.equal(
            (
              await review(
                "legacy",
                legacyPending.record,
                "not_delivered",
                "ticket:legacy-never-attempted",
              )
            ).status,
            200,
          );
          assert.equal(
            (await review("legacy", legacySent.record, "delivered", "invented-receipt")).status,
            422,
          );
          assert.equal(
            (
              await review(
                "legacy",
                legacySent.record,
                "delivered",
                "recorded-legacy-receipt",
                "admin",
              )
            ).status,
            200,
          );
          assert.equal((await list()).body.unresolved, 0);
          assert.equal((await list()).body.history.length, 4);
        },
      );

      await t.test("An old request cannot hide a newer operator review", async () => {
        const row = (await list()).body.items.find(
          (item: any) => item.recordId === qaUnknown.record,
        );
        const oldCommand = {
          dealerId: dealer,
          channel: "whatsapp",
          source: "commercial",
          recordId: row.recordId,
          expectedFingerprint: row.fingerprint,
          expectedReviewId: row.review.id,
          outcome: "not_delivered",
          reference: "qa:synthetic-not-delivered",
          note: "Evidencia sintética controlada para esta comprobación local.",
          confirm: true,
        };
        assert.equal(
          (await review("commercial", qaUnknown.record, "hold", "ticket:second-operator", "admin"))
            .status,
          200,
        );
        assert.equal((await request("/reconciliation", "POST", oldCommand)).status, 409);
        assert.equal(
          (await list()).body.items.find((item: any) => item.recordId === qaUnknown.record)
            .reconciled,
          false,
        );
        const fresh = await review(
          "commercial",
          qaUnknown.record,
          "not_delivered",
          "qa:synthetic-not-delivered",
        );
        assert.equal(fresh.status, 200);
        assert.equal(fresh.body.replayed, false);
      });

      await t.test(
        "Reconciled events cannot re-enter either worker, even if the rehearsal route is enabled",
        async () => {
          // Only this disposable database allows delivery_enabled=true. No provider is constructed or called.
          await owner.query(
            "ALTER TABLE public.commercial_signal_routes DROP CONSTRAINT IF EXISTS commercial_signal_routes_delivery_enabled_check",
          );
          await owner.query(
            "UPDATE public.commercial_signal_routes SET selected_emitter='hgs_direct',delivery_enabled=true WHERE tenant_id=$1 AND channel='whatsapp'",
            [dealer],
          );
          assert.equal(
            await new PostgresCommercialSignalDeliveryRepository(runtime).claimNext(dealer),
            undefined,
          );
          assert.ok(
            (await request("/preview", "POST", choice("ghl", 1))).body.blockers.includes(
              "delivery_not_paused",
            ),
          );
          await owner.query(
            "UPDATE public.commercial_signal_routes SET selected_emitter='ghl',delivery_enabled=false WHERE tenant_id=$1 AND channel='whatsapp'",
            [dealer],
          );
          assert.equal(
            await new PostgresQualificationSignalRepository(runtime).claimNextCapiEvent(dealer),
            undefined,
          );
        },
      );

      let stagedId = "";
      await t.test(
        "Preparation changes one route version while preserving every event's identity and original emitter",
        async () => {
          assert.equal((await request("", "PUT", choice("hgs_direct", 0))).status, 409);
          const result = await request("", "PUT", choice("hgs_direct", 1));
          assert.equal(result.status, 200);
          assert.equal(result.body.route.version, 2);
          assert.equal(result.body.route.deliveryEnabled, false);
          stagedId = result.body.history.id;
          const records = (
            await owner.query(
              "SELECT id::text,emitter,provider_ack_id,status FROM public.commercial_signal_ledger WHERE tenant_id=$1 ORDER BY id",
              [dealer],
            )
          ).rows;
          assert.deepEqual(records, originalEvents);
          assert.equal((await request("", "PUT", choice("hgs_direct", 2))).body.replayed, true);
        },
      );

      const later = await fixture("commercial", "whatsapp", false, "pending");
      await t.test(
        "A new pending event or hold blocks return; concurrent retries record one return only",
        async () => {
          const command = {
            dealerId: dealer,
            channel: "whatsapp",
            expectedVersion: 2,
            note: "Retorno del ensayo local sin reenviar eventos.",
            confirm: true,
          };
          assert.equal(
            (await request(`/history/${stagedId}/rollback`, "POST", command)).status,
            422,
          );
          assert.equal(
            (await review("commercial", later.record, "hold", "ticket:awaiting-review")).status,
            200,
          );
          assert.equal(
            (await request(`/history/${stagedId}/rollback`, "POST", command)).status,
            422,
          );
          assert.equal(
            (await review("commercial", later.record, "not_delivered", "ticket:no-attempt")).status,
            200,
          );
          const results = await Promise.all([
            request(`/history/${stagedId}/rollback`, "POST", command),
            request(`/history/${stagedId}/rollback`, "POST", command),
          ]);
          assert.deepEqual(
            results.map((item) => item.status),
            [200, 200],
          );
          assert.equal(results[0]!.body.history.id, results[1]!.body.history.id);
          assert.equal(results[0]!.body.route.version, 3);
          assert.equal(results[0]!.body.route.selectedEmitter, "ghl");
          assert.equal(results[0]!.body.route.deliveryEnabled, false);
          assert.equal(
            (await request(`/history/${stagedId}/rollback`, "POST", command)).body.replayed,
            true,
          );
        },
      );

      await t.test(
        "An older preparation cannot overwrite a later selection; a changed event invalidates its review",
        async () => {
          const firstHistory = (
            await request(`/history?dealerId=${dealer}&channel=whatsapp`)
          ).body.items.find((item: any) => item.version === 1);
          assert.equal(
            (
              await request(`/history/${firstHistory.id}/rollback`, "POST", {
                dealerId: dealer,
                channel: "whatsapp",
                expectedVersion: 3,
                note: "Intento de retorno de una selección antigua",
                confirm: true,
              })
            ).status,
            409,
          );
          const old = (await list()).body.items.find((item: any) => item.recordId === later.record);
          await owner.query(
            "UPDATE public.commercial_signal_ledger SET delivery_attempts=1,delivery_error='delivery_outcome_unknown' WHERE id=$1",
            [later.record],
          );
          const changed = (await list()).body.items.find(
            (item: any) => item.recordId === later.record,
          );
          assert.equal(changed.stale, true);
          assert.equal(changed.reconciled, false);
          assert.equal(
            (
              await request("/reconciliation", "POST", {
                dealerId: dealer,
                channel: "whatsapp",
                source: "commercial",
                recordId: later.record,
                expectedFingerprint: old.fingerprint,
                expectedReviewId: old.review?.id ?? null,
                outcome: "not_delivered",
                reference: "ticket:old-evidence",
                note: "Referencia anterior que no debe sobrescribir cambios.",
                confirm: true,
              })
            ).status,
            409,
          );
          assert.equal((await request("", "PUT", choice("hgs_direct", 3))).status, 422);
        },
      );

      await t.test(
        "A real uncertain result cannot be declared delivered or not delivered",
        async () => {
          const unknown = await fixture(
            "commercial",
            "instagram",
            false,
            "failed",
            "delivery_outcome_unknown",
            true,
          );
          const row = (
            await request(`/reconciliation?dealerId=${dealer}&channel=instagram`)
          ).body.items.find((item: any) => item.recordId === unknown.record);
          assert.deepEqual(row.allowedOutcomes, ["hold"]);
          for (const outcome of ["delivered", "not_delivered"]) {
            assert.equal(
              (
                await request("/reconciliation", "POST", {
                  dealerId: dealer,
                  channel: "instagram",
                  source: "commercial",
                  recordId: row.recordId,
                  expectedFingerprint: row.fingerprint,
                  expectedReviewId: row.review?.id ?? null,
                  outcome,
                  reference: "ticket:unverified-result",
                  note: "No existe evidencia suficiente de resultado real.",
                  confirm: true,
                })
              ).status,
              422,
            );
          }
        },
      );

      await t.test(
        "Restoring an initially absent route preserves a monotonic history",
        async () => {
          const first = await request("", "PUT", choice("hgs_direct", 0, "messenger"), "admin");
          assert.equal(first.status, 200);
          const restored = await request(
            `/history/${first.body.history.id}/rollback`,
            "POST",
            {
              dealerId: dealer,
              channel: "messenger",
              expectedVersion: 1,
              note: "Restaurar la ausencia de selección del ensayo.",
              confirm: true,
            },
            "admin",
          );
          assert.equal(restored.status, 200);
          assert.equal(restored.body.route, null);
          const next = await request("", "PUT", choice("ghl", 0, "messenger"), "admin");
          assert.equal(next.body.route.version, 3);
        },
      );

      await t.test(
        "Reconciliation and route history remain append-only after runtime privilege initialization and isolated by RLS",
        async () => {
          assert.equal(
            (await runtime.query("SELECT id FROM public.commercial_signal_reconciliations"))
              .rowCount,
            0,
          );
          assert.equal(
            (await runtime.query("SELECT id FROM public.commercial_signal_route_history")).rowCount,
            0,
          );
          for (const table of [
            "commercial_signal_reconciliations",
            "commercial_signal_route_history",
          ]) {
            await assert.rejects(
              runtime.query(`DELETE FROM public.${table}`),
              (error: any) => error.code === "42501",
            );
            await assert.rejects(
              runtime.query(`TRUNCATE public.${table}`),
              (error: any) => error.code === "42501",
            );
          }
          await assert.rejects(
            runtime.query(
              "SELECT setval('public.commercial_signal_reconciliations_revision_seq',1)",
            ),
            (error: any) => error.code === "42501",
          );
          const client = await runtime.connect();
          try {
            await client.query("BEGIN");
            await client.query("SELECT set_config('app.tenant_id',$1,true)", [otherDealer]);
            assert.equal(
              (await client.query("SELECT id FROM public.commercial_signal_reconciliations"))
                .rowCount,
              0,
            );
            await client.query("COMMIT");
          } finally {
            client.release();
          }
        },
      );

      await t.test(
        "A report snapshot remains consistent while another transaction adds a record",
        async () => {
          await withTenantSnapshot(runtime, dealer, async (client) => {
            assert.equal(
              (await client.query("SHOW transaction_isolation")).rows[0].transaction_isolation,
              "repeatable read",
            );
            assert.equal(
              (await client.query("SHOW transaction_read_only")).rows[0].transaction_read_only,
              "on",
            );
            const before = (
              await client.query(
                "SELECT count(*)::int AS count FROM public.commercial_signal_ledger",
              )
            ).rows[0].count;
            await fixture("commercial", "instagram", true, "pending");
            const after = (
              await client.query(
                "SELECT count(*)::int AS count FROM public.commercial_signal_ledger",
              )
            ).rows[0].count;
            assert.equal(after, before);
          });
        },
      );

      await t.test("A claim racing with reconciliation cannot send a reviewed event", async () => {
        const race = await fixture("commercial", "whatsapp", false, "compared");
        const row = (await list()).body.items.find((item: any) => item.recordId === race.record);
        await owner.query(
          "UPDATE public.commercial_signal_routes SET selected_emitter='hgs_direct',delivery_enabled=true WHERE tenant_id=$1 AND channel='whatsapp'",
          [dealer],
        );
        const [claimed, result] = await Promise.all([
          new PostgresCommercialSignalDeliveryRepository(runtime).claimNext(dealer),
          request("/reconciliation", "POST", {
            dealerId: dealer,
            channel: "whatsapp",
            source: "commercial",
            recordId: row.recordId,
            expectedFingerprint: row.fingerprint,
            expectedReviewId: null,
            outcome: "not_delivered",
            reference: "ticket:claim-race",
            note: "Comprobar reclamación concurrente sin invocar proveedores.",
            confirm: true,
          }),
        ]);
        if (claimed) {
          assert.equal(claimed.id, race.record);
          assert.ok([409, 422].includes(result.status));
          assert.equal(
            (await list()).body.items.find((item: any) => item.recordId === race.record).reconciled,
            false,
          );
        } else {
          assert.equal(result.status, 200);
          assert.equal(
            (await list()).body.items.find((item: any) => item.recordId === race.record).reconciled,
            true,
          );
        }
        await owner.query(
          "UPDATE public.commercial_signal_routes SET selected_emitter='ghl',delivery_enabled=false WHERE tenant_id=$1 AND channel='whatsapp'",
          [dealer],
        );
      });

      await t.test(
        "A database failure during history insertion leaves no partial route change",
        async () => {
          const before = (await request(`/history?dealerId=${dealer}&channel=messenger`)).body;
          await owner.query(`CREATE FUNCTION public.fail_g08_history_check() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW.channel='messenger' THEN RAISE EXCEPTION 'owned isolated failure'; END IF; RETURN NEW; END; $$;
        CREATE TRIGGER fail_g08_history_check BEFORE INSERT ON public.commercial_signal_route_history
        FOR EACH ROW EXECUTE FUNCTION public.fail_g08_history_check()`);
          try {
            assert.equal(
              (
                await request(
                  "",
                  "PUT",
                  choice("hgs_direct", before.route.version, "messenger"),
                  "admin",
                )
              ).status,
              500,
            );
            const after = (await request(`/history?dealerId=${dealer}&channel=messenger`)).body;
            assert.deepEqual(after, before);
          } finally {
            await owner.query(
              "DROP TRIGGER fail_g08_history_check ON public.commercial_signal_route_history; DROP FUNCTION public.fail_g08_history_check()",
            );
          }
        },
      );

      assert.equal(
        (
          await owner.query(
            "SELECT count(*)::int AS count FROM public.user_tenant_memberships WHERE user_id=ANY($1::uuid[])",
            [[manager.id, advisor.id]],
          )
        ).rows[0].count,
        2,
      );
    } finally {
      if (server) {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server!.close(() => resolve()));
      }
      await runtime.end();
      await owner.end();
    }
  },
);
