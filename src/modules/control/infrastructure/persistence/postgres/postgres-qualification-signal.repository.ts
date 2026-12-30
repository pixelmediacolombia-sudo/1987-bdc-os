import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type {
  CapiDeliveryEvent,
  QualificationCompletion,
  QualificationCompletionPort,
  QualificationSignalRepository,
} from "@/modules/control/application/ports/qualification-signal.port";
import { buildMetaCapiPayload, hasMetaCapiAttribution } from "@/modules/decisions/domain/meta-capi";
import {
  findMetaCapiEnvConfig,
  type MetaCapiTenantConfig,
} from "@/modules/control/infrastructure/meta-capi.config";

type ContactSignalRow = {
  id: string;
  phone: string | null;
  email: string | null;
};
type SourceMessageRow = {
  message_id: string;
  touchpoint_id: string | null;
  ctwa_clid: string | null;
  channel: string;
};

type DealerMetaRow = {
  dealer_document: string;
  qualification_signal_enabled: boolean;
  meta_capi_enabled: boolean;
  meta_dataset_id: string | null;
  encrypted_meta_access_token: string | null;
  meta_event_name: string | null;
  meta_test_event_code: string | null;
};

export class PostgresQualificationSignalRepository
  implements QualificationCompletionPort, QualificationSignalRepository
{
  constructor(
    private readonly pool: Pool,
    private readonly metaCapiDealers: MetaCapiTenantConfig[] = [],
    private readonly metaCapiEventName = "LeadSubmitted",
  ) {}

  async enqueueWithinTransaction(
    client: PoolClient,
    input: QualificationCompletion,
  ): Promise<void> {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      `commercial-signal-dealer:${input.tenantId}`,
    ]);
    const contact = await client.query<ContactSignalRow>(
      `SELECT id::text AS id, phone, email
         FROM public.contacts
        WHERE tenant_id = $1 AND provider_contact_id = $2
        LIMIT 1`,
      [input.tenantId, input.providerContactId],
    );
    const contactRow = contact.rows[0];
    if (!contactRow) throw new Error("Qualification completion contact was not found");

    const dealer = await client.query<DealerMetaRow>(
      `SELECT qualification_signal_enabled, meta_dataset_id, encrypted_meta_access_token, meta_event_name, meta_test_event_code
         FROM public.tenants
        WHERE dealer_id = $1
        LIMIT 1`,
      [input.tenantId],
    );
    const dealerRow = dealer.rows[0];
    if (!dealerRow) throw new Error("Qualification completion dealer was not found");
    if (!dealerRow.qualification_signal_enabled) return;

    const answered = await client.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
         FROM public.objectives
        WHERE tenant_id = $1 AND contact_id = $2 AND answered = true`,
      [input.tenantId, contactRow.id],
    );
    const completion = await client.query<{ qualification_completed_at: Date | null }>(
      `SELECT qualification_completed_at
         FROM public.objectives
        WHERE id = $1 AND tenant_id = $2
        LIMIT 1`,
      [input.ledgerEntryId, input.tenantId],
    );
    const eventTime = completion.rows[0]?.qualification_completed_at ?? new Date();
    const eventName =
      this.metaCapiEventName || dealerRow.meta_event_name?.trim() || "LeadSubmitted";
    const sourceRows = input.sourceExternalId
      ? (
          await client.query<SourceMessageRow>(
            `SELECT m.id::text AS message_id, touchpoint.id::text AS touchpoint_id, touchpoint.ctwa_clid,
              CASE WHEN lower(cv.channel) IN ('facebook','fb','messenger') THEN 'messenger'
                WHEN lower(cv.channel) IN ('instagram','ig') THEN 'instagram' ELSE lower(cv.channel) END AS channel
         FROM public.messages m
         JOIN public.conversations cv ON cv.id=m.conversation_id AND cv.tenant_id=m.tenant_id
         LEFT JOIN public.marketing_touchpoints touchpoint
           ON touchpoint.tenant_id=m.tenant_id AND touchpoint.message_id=m.id
        WHERE m.tenant_id=$1 AND cv.contact_id=$2 AND m.external_id=$3 AND m.direction='inbound'
        ORDER BY m.created_at,m.id LIMIT 2`,
            [input.tenantId, contactRow.id, input.sourceExternalId],
          )
        ).rows
      : [];
    const source = sourceRows.length === 1 ? sourceRows[0] : undefined;
    if (source && ["LeadSubmitted", "QualifiedLead"].includes(eventName)) {
      const routed = await client.query(
        `SELECT 1 FROM public.commercial_signal_routes WHERE tenant_id=$1
          AND channel=$2 AND event_name='LeadSubmitted' AND delivery_enabled=true`,
        [input.tenantId, source.channel],
      );
      if (routed.rowCount) return;
    }
    const attributionStatus = !input.sourceExternalId
      ? "source_missing"
      : sourceRows.length > 1
        ? "source_ambiguous"
        : !source
          ? "source_message_missing"
          : !source.touchpoint_id
            ? "organic"
            : hasMetaCapiAttribution(source.ctwa_clid)
              ? "verified_click"
              : "referral_without_click";
    const eventStatus =
      attributionStatus === "verified_click"
        ? "pending"
        : attributionStatus === "organic" || attributionStatus === "referral_without_click"
          ? "skipped_no_attribution"
          : "needs_attribution_review";
    const reviewReason = eventStatus === "needs_attribution_review" ? attributionStatus : null;
    const payload = buildMetaCapiPayload({
      eventName,
      eventId: input.ledgerEntryId,
      eventTime,
      dealer: input.tenantId,
      contactId: contactRow.id,
      phone: contactRow.phone ?? undefined,
      email: contactRow.email ?? undefined,
      ctwaClid:
        attributionStatus === "verified_click" ? (source?.ctwa_clid ?? undefined) : undefined,
      objectivesAnswered: Number.parseInt(answered.rows[0]?.count ?? "0", 10),
    });

    await client.query(
      `INSERT INTO public.capi_events
         (dealer_id, contact_id, ledger_entry_id, event_name, event_id, event_time, payload_sent,
          status, source_message_id, touchpoint_id, attribution_status, attribution_review_reason)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9::uuid, $10::uuid, $11, $12)
       ON CONFLICT (dealer_id, event_id) DO NOTHING`,
      [
        input.tenantId,
        contactRow.id,
        input.ledgerEntryId,
        eventName,
        input.ledgerEntryId,
        eventTime,
        JSON.stringify(payload),
        eventStatus,
        source?.message_id ?? null,
        source?.touchpoint_id ?? null,
        attributionStatus,
        reviewReason,
      ],
    );
  }

  async listDealerIds(): Promise<string[]> {
    const result = await this.pool.query<{ dealer_id: string }>(
      "SELECT dealer_id::text AS dealer_id FROM public.list_qualification_signal_dealers()",
    );
    return result.rows.map((row) => row.dealer_id);
  }

  async claimNextCapiEvent(dealerId: string): Promise<CapiDeliveryEvent | undefined> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await this.setTenantContext(client, dealerId);
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
        `commercial-signal-dealer:${dealerId}`,
      ]);
      await client.query(
        `UPDATE public.capi_events SET status='needs_attribution_review',
          attribution_status='legacy_unverified', attribution_review_reason='legacy_event_without_message_link',
          updated_at=now()
         WHERE dealer_id=$1 AND status='pending'
           AND (source_message_id IS NULL OR touchpoint_id IS NULL)`,
        [dealerId],
      );
      await client.query(
        `UPDATE public.capi_events SET status='needs_attribution_review',
          last_error='delivery_outcome_unknown',attribution_review_reason='delivery_outcome_unknown',
          claim_token=NULL,claimed_at=NULL,updated_at=now()
         WHERE dealer_id=$1 AND status='pending' AND claimed_at<now()-interval '60 seconds'`,
        [dealerId],
      );
      const envConfig = findMetaCapiEnvConfig(dealerId, this.metaCapiDealers);
      const claimToken = randomUUID();
      const candidates = await client.query<{
        id: string;
        event_id: string;
        event_name: string;
        payload_sent: Record<string, unknown>;
        meta_dataset_id: string | null;
        encrypted_meta_access_token: string | null;
        meta_test_event_code: string | null;
        meta_capi_enabled: boolean;
      }>(
        `SELECT e.id, e.event_id, e.event_name, e.payload_sent,
                t.meta_dataset_id, t.encrypted_meta_access_token, t.meta_test_event_code,
                t.meta_capi_enabled
             FROM public.capi_events AS e
             JOIN public.tenants AS t ON t.dealer_id = e.dealer_id
             JOIN public.commercial_qualification AS cq
               ON cq.tenant_id=e.dealer_id AND cq.contact_id=e.contact_id
              AND cq.status='ready_to_advance' AND cq.source_message_id=e.source_message_id
            WHERE e.dealer_id = $1
              AND t.qualification_signal_enabled = true
              AND e.status = 'pending' AND e.delivery_review_required=false
              AND e.source_message_id IS NOT NULL AND e.touchpoint_id IS NOT NULL
              AND e.attribution_status IN ('verified_click','human_reviewed_click')
              AND NOT EXISTS (
                SELECT 1 FROM public.commercial_signal_ledger direct
                WHERE direct.tenant_id=e.dealer_id AND direct.source_message_id=e.source_message_id
                  AND direct.event_name='LeadSubmitted' AND direct.delivery_attempts>0
              )
              AND e.next_attempt_at <= now()
              AND NOT EXISTS (
                SELECT 1 FROM public.commercial_signal_routes r
                JOIN public.messages sm ON sm.tenant_id=e.dealer_id AND sm.id=e.source_message_id
                JOIN public.conversations sc ON sc.tenant_id=sm.tenant_id AND sc.id=sm.conversation_id
                WHERE r.tenant_id=e.dealer_id AND r.event_name='LeadSubmitted'
                  AND r.delivery_enabled=true AND e.event_name IN ('LeadSubmitted','QualifiedLead')
                  AND r.channel=CASE WHEN lower(sc.channel) IN ('facebook','fb','messenger') THEN 'messenger'
                    WHEN lower(sc.channel) IN ('instagram','ig') THEN 'instagram' ELSE lower(sc.channel) END
              )
               AND e.claimed_at IS NULL
            ORDER BY e.created_at
            LIMIT 100
            FOR UPDATE OF e SKIP LOCKED`,
        [dealerId],
      );
      const selected = candidates.rows.find((candidate) =>
        Boolean(
          candidate.meta_capi_enabled &&
          (envConfig || (candidate.meta_dataset_id && candidate.encrypted_meta_access_token)),
        ),
      );
      if (!selected) {
        await client.query("COMMIT");
        return undefined;
      }

      const result = await client.query<{
        id: string;
        event_id: string;
        event_name: string;
        payload_sent: Record<string, unknown>;
        meta_dataset_id: string | null;
        encrypted_meta_access_token: string | null;
        meta_test_event_code: string | null;
        meta_capi_enabled: boolean;
      }>(
        `UPDATE public.capi_events AS e
            SET claim_token = $2, claimed_at = now(), updated_at = now()
          FROM public.tenants AS t
         WHERE e.id = $1 AND t.dealer_id = e.dealer_id
           AND t.qualification_signal_enabled = true
        RETURNING e.id, e.event_id, e.event_name, e.payload_sent,
                  t.meta_dataset_id, t.encrypted_meta_access_token, t.meta_test_event_code,
                  t.meta_capi_enabled`,
        [selected.id, claimToken],
      );
      await client.query("COMMIT");
      const row = result.rows[0];
      if (!row) return undefined;
      return {
        id: row.id,
        dealerId,
        eventId: row.event_id,
        eventName: row.event_name,
        payloadSent: row.payload_sent,
        ...(envConfig?.datasetId || row.meta_dataset_id
          ? { datasetId: envConfig?.datasetId ?? row.meta_dataset_id! }
          : {}),
        ...(envConfig?.accessToken ? { accessToken: envConfig.accessToken } : {}),
        ...(!envConfig && row.encrypted_meta_access_token
          ? { encryptedAccessToken: row.encrypted_meta_access_token }
          : {}),
        ...(row.meta_test_event_code ? { testEventCode: row.meta_test_event_code } : {}),
      };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async markCapiSent(eventId: string, dealerId: string, fbtraceId?: string): Promise<void> {
    await this.updateDelivery("capi_events", dealerId, eventId, "sent", undefined, fbtraceId);
  }

  async markCapiFailure(input: {
    dealerId: string;
    eventId: string;
    error: string;
    retryable: boolean;
    rateLimited?: boolean;
  }): Promise<void> {
    await this.updateDelivery("capi_events", input.dealerId, input.eventId, undefined, input);
  }

  private async updateDelivery(
    table: "capi_events",
    dealerId: string,
    eventId: string,
    success?: "sent",
    failure?: { error: string; retryable: boolean; rateLimited?: boolean },
    fbtraceId?: string,
  ): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await this.setTenantContext(client, dealerId);
      if (success === "sent") {
        await client.query(
          `UPDATE public.${table}
              SET status = 'sent', fbtrace_id = COALESCE($3, fbtrace_id),
                  claim_token = NULL, claimed_at = NULL, updated_at = now()
            WHERE dealer_id = $1 AND event_id = $2 AND status='pending' AND claim_token IS NOT NULL`,
          [dealerId, eventId, fbtraceId ?? null],
        );
      } else if (failure) {
        const increment = failure.rateLimited ? 0 : 1;
        await client.query(
          `UPDATE public.${table}
              SET attempts = attempts + $3,
                  status = CASE WHEN NOT $4::boolean THEN 'failed'
                                WHEN attempts + $3 >= 5 THEN 'abandoned'
                                ELSE 'pending' END,
                  last_error = $5,
                  next_attempt_at = CASE
                    WHEN $6::boolean THEN now() + interval '5 minutes'
                    WHEN attempts + $3 = 1 THEN now() + interval '1 minute'
                    WHEN attempts + $3 = 2 THEN now() + interval '5 minutes'
                    WHEN attempts + $3 = 3 THEN now() + interval '15 minutes'
                    WHEN attempts + $3 = 4 THEN now() + interval '1 hour'
                    ELSE now() + interval '6 hours'
                  END,
                  claim_token = NULL, claimed_at = NULL, updated_at = now()
            WHERE dealer_id = $1 AND event_id = $2 AND status='pending' AND claim_token IS NOT NULL`,
          [
            dealerId,
            eventId,
            increment,
            failure.retryable,
            failure.error.slice(0, 1000),
            failure.rateLimited ?? false,
          ],
        );
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  private async setTenantContext(client: PoolClient, dealerId: string): Promise<void> {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [dealerId]);
  }
}
