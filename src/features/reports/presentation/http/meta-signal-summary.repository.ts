import { readSignalReviewFacts } from "@/modules/control/infrastructure/persistence/postgres/commercial-signal-operations.repository";
import { isSignalReconciled } from "@/modules/control/domain/signal-review.domain";
import type { SignalChannel } from "@/modules/control/domain/signal-review.domain";
import type { PoolClient } from "pg";

// Counts cover the complete filtered ledger, independent of pagination.
// Each denominator has its own identity; appointment joins cannot multiply signals.
export async function metaSignalSummary(
  client: PoolClient,
  dealerId: string,
  channel: string,
  status: string,
) {
  const result = await client.query(
    `WITH signals AS MATERIALIZED (
      SELECT l.*,cv.id AS conversation_id,
        (l.reason_code IN ('local_qa_fixture','apx_g08_qa') OR tp.provenance='qa_local' OR tp.advertised_vehicle_evidence_kind='qa') AS is_qa
      FROM public.commercial_signal_ledger l
      JOIN public.opportunities o ON o.id=l.opportunity_id AND o.tenant_id=l.tenant_id AND o.contact_id=l.contact_id
      JOIN public.contacts c ON c.id=l.contact_id AND c.tenant_id=l.tenant_id
      LEFT JOIN public.messages m ON m.id=l.source_message_id AND m.tenant_id=l.tenant_id AND m.direction='inbound'
      LEFT JOIN public.conversations cv ON cv.id=m.conversation_id AND cv.tenant_id=l.tenant_id AND cv.contact_id=l.contact_id
      LEFT JOIN public.marketing_touchpoints tp ON tp.id=l.touchpoint_id AND tp.tenant_id=l.tenant_id
        AND tp.message_id=m.id AND tp.conversation_id=cv.id AND tp.contact_id=l.contact_id
      WHERE l.tenant_id=$1 AND l.event_name='LeadSubmitted'
        AND ($2::text='' OR l.channel=$2) AND ($3::text='' OR l.status=$3)
    ), visits AS (
      SELECT DISTINCT a.id,e.arrival_at,e.sale_folio
      FROM signals l
      JOIN public.appointments a ON a.tenant_id=l.tenant_id AND a.opportunity_id=l.opportunity_id AND a.contact_id=l.contact_id
      LEFT JOIN public.appointment_evidence e ON e.tenant_id=a.tenant_id AND e.appointment_id=a.id
    )
    SELECT count(*)::int AS "totalSignals",
      count(DISTINCT contact_id)::int AS contacts,
      count(DISTINCT opportunity_id)::int AS opportunities,
      count(DISTINCT conversation_id)::int AS conversations,
      count(*) FILTER (WHERE is_qa)::int AS "qaSignals",
      count(*) FILTER (WHERE NOT COALESCE(is_qa,false) AND status IN ('sent','confirmed')
        AND emitter IS NOT NULL AND NULLIF(trim(provider_ack_id),'') IS NOT NULL
        AND delivered_at IS NOT NULL AND delivery_error IS DISTINCT FROM 'delivery_outcome_unknown')::int AS "acknowledgedSignals",
      count(*) FILTER (WHERE status IN ('pending','compared','failed')
        OR (status IN ('sent','confirmed') AND (emitter IS NULL OR NULLIF(trim(provider_ack_id),'') IS NULL
          OR delivered_at IS NULL)))::int AS "unresolvedSignals",
      count(*) FILTER (WHERE delivery_error='delivery_outcome_unknown')::int AS "uncertainSignals",
      (SELECT count(*)::int FROM visits) AS appointments,
      (SELECT count(*)::int FROM visits WHERE arrival_at IS NOT NULL) AS "arrivalsRecorded",
      (SELECT count(*)::int FROM visits WHERE NULLIF(trim(sale_folio),'') IS NOT NULL) AS "salesDeclared"
    FROM signals`,
    [dealerId, channel, status],
  );
  const records = (
    await readSignalReviewFacts(client, dealerId, channel as SignalChannel | "")
  ).filter((item) => item.source === "commercial" && (!status || item.status === status));
  return {
    ...result.rows[0],
    unresolvedSignals: records.filter((item) => !isSignalReconciled(item)).length,
    reconciledSignals: records.filter(isSignalReconciled).length,
  };
}
