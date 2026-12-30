import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { withTenant } from "@/features/identity/infrastructure/persistence/postgres/tenant-transaction";
import {
  buildCommercialLeadPayload,
  retryDelayMs,
  type MetaCapiPayload,
} from "@/modules/decisions/domain/meta-capi";

export type CommercialDelivery = {
  id: string;
  dealerId: string;
  claimToken: string;
  datasetId: string;
  encryptedAccessToken: string;
  payload: MetaCapiPayload;
  testEventCode?: string;
};

export interface CommercialSignalDeliveryRepository {
  listDealerIds(): Promise<string[]>;
  claimNext(dealerId: string): Promise<CommercialDelivery | undefined>;
  markSent(delivery: CommercialDelivery, providerAckId?: string): Promise<boolean>;
  markFailure(delivery: CommercialDelivery, error: string, retryable: boolean): Promise<boolean>;
}

type Candidate = {
  id: string;
  contactId: string;
  eventTime: Date;
  phone: string | null;
  email: string | null;
  ctwaClid: string;
  datasetId: string;
  encryptedAccessToken: string;
  testEventCode: string | null;
  routeVersion: number;
  payloadSnapshot: MetaCapiPayload | null;
  datasetIdSnapshot: string | null;
};

export class PostgresCommercialSignalDeliveryRepository implements CommercialSignalDeliveryRepository {
  constructor(private readonly pool: Pool) {}

  async listDealerIds(): Promise<string[]> {
    const result = await this.pool.query<{ dealer_id: string }>(
      "SELECT dealer_id::text FROM public.list_qualification_signal_dealers()",
    );
    return result.rows.map((row) => row.dealer_id);
  }

  async claimNext(dealerId: string): Promise<CommercialDelivery | undefined> {
    return withTenant(this.pool, dealerId, async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
        `commercial-signal-dealer:${dealerId}`,
      ]);
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
        `commercial-route:${dealerId}:whatsapp:LeadSubmitted`,
      ]);
      // An expired claim may already have reached the provider. Never reclaim it for delivery.
      await client.query(
        `UPDATE public.commercial_signal_ledger SET status='failed',
           delivery_error='delivery_outcome_unknown',claim_token=NULL,claimed_at=NULL
         WHERE tenant_id=$1 AND emitter='hgs_direct' AND status='compared'
           AND claimed_at<now()-interval '90 seconds'`,
        [dealerId],
      );
      const candidate = (
        await client.query<Candidate>(
          `SELECT l.id::text, l.contact_id::text AS "contactId", q.updated_at AS "eventTime",
                c.phone,c.email,tp.ctwa_clid AS "ctwaClid",t.meta_dataset_id AS "datasetId",
                t.encrypted_meta_access_token AS "encryptedAccessToken",
                t.meta_test_event_code AS "testEventCode",r.version AS "routeVersion",
                l.payload_snapshot AS "payloadSnapshot",l.dataset_id_snapshot AS "datasetIdSnapshot"
           FROM public.commercial_signal_ledger l
           JOIN public.commercial_signal_routes r ON r.tenant_id=l.tenant_id AND r.channel=l.channel
             AND r.event_name=l.event_name AND r.selected_emitter='hgs_direct' AND r.delivery_enabled=true
           JOIN public.tenants t ON t.dealer_id=l.tenant_id AND t.meta_capi_enabled=true
           JOIN public.contacts c ON c.id=l.contact_id AND c.tenant_id=l.tenant_id AND c.consent_state='granted'
           JOIN public.opportunities o ON o.id=l.opportunity_id AND o.tenant_id=l.tenant_id
             AND o.contact_id=l.contact_id AND o.archived_at IS NULL AND o.stage<>'lost'
           JOIN public.commercial_qualification q ON q.tenant_id=l.tenant_id AND q.contact_id=l.contact_id
             AND q.status='ready_to_advance' AND q.source_message_id=l.source_message_id
           JOIN public.marketing_touchpoints tp ON tp.id=l.touchpoint_id AND tp.tenant_id=l.tenant_id
             AND tp.contact_id=l.contact_id AND tp.message_id=l.source_message_id
             AND tp.channel='whatsapp' AND tp.provenance<>'qa_local' AND NULLIF(trim(tp.ctwa_clid),'') IS NOT NULL
          WHERE l.tenant_id=$1 AND l.event_name='LeadSubmitted' AND l.channel='whatsapp'
            AND l.status='compared' AND l.delivery_review_required=false AND l.reason_code='eligible_for_comparison'
            AND (l.emitter IS NULL OR l.emitter='hgs_direct')
            AND NOT EXISTS (SELECT 1 FROM public.commercial_signal_ledger prior
              WHERE prior.tenant_id=l.tenant_id AND prior.source_message_id=l.source_message_id
                AND prior.event_name=l.event_name AND prior.id<>l.id
                AND (prior.delivery_attempts>0 OR prior.status IN ('sent','confirmed') OR prior.emitter='ghl'))
            AND l.next_attempt_at<=now()
            AND l.claimed_at IS NULL
            AND NULLIF(t.meta_dataset_id,'') IS NOT NULL
            AND NULLIF(t.encrypted_meta_access_token,'') IS NOT NULL
            AND (l.dataset_id_snapshot IS NULL OR l.dataset_id_snapshot=t.meta_dataset_id)
            AND (NULLIF(trim(c.phone),'') IS NOT NULL OR NULLIF(trim(c.email),'') IS NOT NULL)
            AND NOT EXISTS (SELECT 1 FROM public.capi_events old
              WHERE old.dealer_id=l.tenant_id AND old.contact_id=l.contact_id
                AND old.source_message_id=l.source_message_id
                AND old.event_name IN ('LeadSubmitted','QualifiedLead')
                AND old.status IN ('pending','sent','failed','abandoned','needs_attribution_review'))
          ORDER BY l.created_at,l.id LIMIT 1 FOR UPDATE OF l SKIP LOCKED`,
          [dealerId],
        )
      ).rows[0];
      if (!candidate) return undefined;
      const payload =
        candidate.payloadSnapshot ??
        buildCommercialLeadPayload({
          eventId: candidate.id,
          eventTime: candidate.eventTime,
          dealer: dealerId,
          contactId: candidate.contactId,
          phone: candidate.phone ?? undefined,
          email: candidate.email ?? undefined,
          ctwaClid: candidate.ctwaClid,
        });
      const claimToken = randomUUID();
      const claimed = await client.query(
        `UPDATE public.commercial_signal_ledger SET
           emitter='hgs_direct',route_version=COALESCE(route_version,$2),
           payload_snapshot=COALESCE(payload_snapshot,$3::jsonb),
           dataset_id_snapshot=COALESCE(dataset_id_snapshot,$4),
           claim_token=$5,claimed_at=now(),delivery_attempts=delivery_attempts+1
         WHERE tenant_id=$1 AND id=$6 AND status='compared'`,
        [
          dealerId,
          candidate.routeVersion,
          JSON.stringify(payload),
          candidate.datasetId,
          claimToken,
          candidate.id,
        ],
      );
      if (claimed.rowCount !== 1) return undefined;
      return {
        id: candidate.id,
        dealerId,
        claimToken,
        datasetId: candidate.datasetIdSnapshot ?? candidate.datasetId,
        encryptedAccessToken: candidate.encryptedAccessToken,
        payload,
        ...(candidate.testEventCode ? { testEventCode: candidate.testEventCode } : {}),
      };
    });
  }

  async markSent(delivery: CommercialDelivery, providerAckId?: string): Promise<boolean> {
    return withTenant(this.pool, delivery.dealerId, async (client) => {
      const result = await client.query(
        `UPDATE public.commercial_signal_ledger SET status='sent',provider_ack_id=$4,
           delivery_error=NULL,delivered_at=now(),claim_token=NULL,claimed_at=NULL
         WHERE tenant_id=$1 AND id=$2 AND claim_token=$3 AND emitter='hgs_direct' AND status='compared'`,
        [delivery.dealerId, delivery.id, delivery.claimToken, providerAckId ?? null],
      );
      return result.rowCount === 1;
    });
  }

  async markFailure(
    delivery: CommercialDelivery,
    error: string,
    retryable: boolean,
  ): Promise<boolean> {
    return withTenant(this.pool, delivery.dealerId, async (client) => {
      const attempts = await client.query<{ delivery_attempts: number }>(
        `SELECT delivery_attempts FROM public.commercial_signal_ledger
         WHERE tenant_id=$1 AND id=$2 AND claim_token=$3 AND emitter='hgs_direct' AND status='compared' FOR UPDATE`,
        [delivery.dealerId, delivery.id, delivery.claimToken],
      );
      const count = attempts.rows[0]?.delivery_attempts;
      if (count === undefined) return false;
      const retry = retryable && count < 5;
      const result = await client.query(
        `UPDATE public.commercial_signal_ledger SET status=$4,delivery_error=$5,
           next_attempt_at=now()+($6::bigint*interval '1 millisecond'),
           claim_token=NULL,claimed_at=NULL
         WHERE tenant_id=$1 AND id=$2 AND claim_token=$3 AND status='compared'`,
        [
          delivery.dealerId,
          delivery.id,
          delivery.claimToken,
          retry ? "compared" : "failed",
          error.slice(0, 180),
          retry ? retryDelayMs(count) : 0,
        ],
      );
      return result.rowCount === 1;
    });
  }
}
