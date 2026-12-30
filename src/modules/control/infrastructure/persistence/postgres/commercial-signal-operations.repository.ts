import type { Pool, PoolClient } from "pg";
import {
  withTenant,
  withTenantSnapshot,
} from "@/features/identity/infrastructure/persistence/postgres/tenant-transaction";
import {
  appendAudit,
  type IdentityUser,
} from "@/features/identity/presentation/http/routes/route-helpers";
import {
  SignalOperationError,
  signalFingerprint,
  isSignalReconciled,
  publicSignalReview,
  reviewEvidenceKind,
  type SignalChannel,
  type SignalEmitter,
  type SignalSource,
  type SignalReviewFacts,
  type ReviewOutcome,
} from "@/modules/control/domain/signal-review.domain";

type Route = {
  channel: SignalChannel;
  eventName: string;
  selectedEmitter: SignalEmitter;
  deliveryEnabled: boolean;
  version: number;
  changedAt: Date;
};
type Choice = {
  dealerId: string;
  channel: SignalChannel;
  emitter: SignalEmitter;
  expectedVersion: number;
};
type History = {
  id: string;
  channel: SignalChannel;
  action: "stage" | "rollback";
  previousEmitter: SignalEmitter | null;
  selectedEmitter: SignalEmitter | null;
  version: number;
  revertsHistoryId: string | null;
  actorName: string;
  note: string;
  createdAt: Date;
};

const ROUTE_FIELDS = `channel,event_name AS "eventName",selected_emitter AS "selectedEmitter",
  delivery_enabled AS "deliveryEnabled",version,changed_at AS "changedAt"`;
const HISTORY_FIELDS = `id::text,channel,action,previous_emitter AS "previousEmitter",selected_emitter AS "selectedEmitter",
  version,reverts_history_id::text AS "revertsHistoryId",actor_name AS "actorName",note,created_at AS "createdAt"`;

export async function readSignalReviewFacts(
  client: PoolClient,
  dealerId: string,
  channel: SignalChannel | "",
) {
  const result = await client.query<SignalReviewFacts>(
    `WITH facts AS (
        SELECT 'commercial' AS source,l.id::text AS "recordId",l.id::text AS "eventId",l.channel,
          o.title AS label,l.status,l.emitter,l.delivery_attempts AS attempts,l.provider_ack_id AS "ackId",
          l.delivered_at::text AS "deliveredAt",l.delivery_error AS error,
          COALESCE(l.reason_code IN ('local_qa_fixture','apx_g08_qa') OR tp.provenance='qa_local'
            OR tp.advertised_vehicle_evidence_kind='qa',false) AS "isQa",
          l.delivery_review_required AS frozen,(l.claim_token IS NOT NULL OR l.claimed_at IS NOT NULL) AS "inFlight",
          jsonb_build_object('id',l.id,'event',l.event_name,'channel',l.channel,'status',l.status,
            'contact',l.contact_id,'opportunity',l.opportunity_id,'source',l.source_message_id,'touchpoint',l.touchpoint_id,
            'emitter',l.emitter,'routeVersion',l.route_version,'attempts',l.delivery_attempts,
            'ack',l.provider_ack_id,'deliveredAt',l.delivered_at,'error',l.delivery_error,
            'claim',l.claim_token,'claimedAt',l.claimed_at,'reason',l.reason_code,'revision',l.qualification_revision,
            'dataset',l.dataset_id_snapshot,'payload',l.payload_snapshot,'provenance',tp.provenance,
            'vehicleEvidence',tp.advertised_vehicle_evidence_kind) AS snapshot
        FROM public.commercial_signal_ledger l
        JOIN public.opportunities o ON o.tenant_id=l.tenant_id AND o.id=l.opportunity_id AND o.contact_id=l.contact_id
        LEFT JOIN public.marketing_touchpoints tp ON tp.tenant_id=l.tenant_id AND tp.id=l.touchpoint_id
        WHERE l.tenant_id=$1 AND l.event_name='LeadSubmitted' AND l.status IN ('pending','compared','failed','sent','confirmed')
        UNION ALL
        SELECT 'legacy',e.id::text,e.event_id,
          CASE WHEN lower(cv.channel) IN ('facebook','fb','messenger') THEN 'messenger'
            WHEN lower(cv.channel) IN ('instagram','ig') THEN 'instagram'
            WHEN lower(cv.channel)='whatsapp' THEN 'whatsapp' END,
          COALESCE(c.display_name,'Evento CAPI anterior'),e.status,'hgs_direct',e.attempts,e.fbtrace_id,
          CASE WHEN e.status='sent' THEN e.updated_at::text END,e.last_error,
          (c.provider_contact_id LIKE 'manual:qa-permanent:apx-g08%' OR c.provider_contact_id LIKE 'qa-g08-review:%'),
          e.delivery_review_required,(e.claim_token IS NOT NULL OR e.claimed_at IS NOT NULL),
          jsonb_build_object('id',e.id,'eventId',e.event_id,'event',e.event_name,'status',e.status,
            'contact',e.contact_id,'source',e.source_message_id,'touchpoint',e.touchpoint_id,'attempts',e.attempts,
            'ack',e.fbtrace_id,'error',e.last_error,'claim',e.claim_token,'claimedAt',e.claimed_at,
            'updatedAt',e.updated_at,'payload',e.payload_sent,'attribution',e.attribution_status,
            'channel',cv.channel,'providerContact',c.provider_contact_id)
        FROM public.capi_events e
        JOIN public.contacts c ON c.tenant_id=e.dealer_id AND c.id=e.contact_id
        LEFT JOIN public.messages m ON m.tenant_id=e.dealer_id AND m.id=e.source_message_id
        LEFT JOIN public.conversations cv ON cv.tenant_id=m.tenant_id AND cv.id=m.conversation_id AND cv.contact_id=e.contact_id
        WHERE e.dealer_id=$1 AND e.event_name IN ('LeadSubmitted','QualifiedLead')
          AND e.status IN ('pending','failed','abandoned','needs_attribution_review','sent')
      ) SELECT f.*,r.id::text AS "reviewId",r.outcome AS "reviewOutcome",r.snapshot_fingerprint AS "reviewFingerprint",
          r.reference AS "reviewReference",r.note AS "reviewNote",r.actor_name AS "reviewActor",r.created_at AS "reviewedAt"
        FROM facts f
        LEFT JOIN LATERAL (SELECT * FROM public.commercial_signal_reconciliations r
          WHERE r.tenant_id=$1 AND r.source=f.source AND r.event_record_id=f."recordId"::uuid
          ORDER BY r.revision DESC LIMIT 1) r ON true
        WHERE ($2::text='' OR f.channel=$2 OR f.channel IS NULL) ORDER BY f.source,f."recordId"`,
    [dealerId, channel],
  );
  return result.rows;
}

export class CommercialSignalOperationsRepository {
  constructor(private readonly pool: Pool) {}

  async listRoutes(dealerId: string) {
    return withTenantSnapshot(this.pool, dealerId, async (client) => ({
      routes: (
        await client.query<Route>(
          `SELECT ${ROUTE_FIELDS} FROM public.commercial_signal_routes
         WHERE tenant_id=$1 AND event_name='LeadSubmitted' ORDER BY channel`,
          [dealerId],
        )
      ).rows,
      deliveryEnabled: false,
    }));
  }

  private async lock(client: PoolClient, dealerId: string, channel: SignalChannel) {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      `commercial-signal-dealer:${dealerId}`,
    ]);
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      `commercial-route:${dealerId}:${channel}:LeadSubmitted`,
    ]);
  }

  private async route(client: PoolClient, dealerId: string, channel: SignalChannel) {
    return (
      (
        await client.query<Route>(
          `SELECT ${ROUTE_FIELDS} FROM public.commercial_signal_routes
       WHERE tenant_id=$1 AND channel=$2 AND event_name='LeadSubmitted'`,
          [dealerId, channel],
        )
      ).rows[0] ?? null
    );
  }

  async listReviews(dealerId: string, channel: SignalChannel, offset: number) {
    return withTenantSnapshot(this.pool, dealerId, async (client) => {
      const facts = await readSignalReviewFacts(client, dealerId, channel);
      const history = (
        await client.query(
          `SELECT id::text,source,event_record_id::text AS "recordId",event_id AS "eventId",outcome,
          evidence_kind AS "evidenceKind",reference,note,actor_name AS "actorName",created_at AS "createdAt"
         FROM public.commercial_signal_reconciliations
         WHERE tenant_id=$1 AND (channel=$2 OR channel IS NULL) ORDER BY revision DESC LIMIT 50`,
          [dealerId, channel],
        )
      ).rows;
      return {
        items: facts.slice(offset, offset + 25).map(publicSignalReview),
        total: facts.length,
        unresolved: facts.filter((item) => !isSignalReconciled(item)).length,
        history,
        limit: 25,
        offset,
        hasMore: facts.length > offset + 25,
      };
    });
  }

  async review(
    input: {
      dealerId: string;
      channel: SignalChannel;
      source: SignalSource;
      recordId: string;
      expectedFingerprint: string;
      expectedReviewId: string | null;
      outcome: ReviewOutcome;
      reference: string;
      note: string;
    },
    user: IdentityUser,
    auditId: string,
  ) {
    return withTenant(this.pool, input.dealerId, async (client) => {
      await this.lock(client, input.dealerId, input.channel);
      const table = input.source === "commercial" ? "commercial_signal_ledger" : "capi_events";
      const tenantColumn = input.source === "commercial" ? "tenant_id" : "dealer_id";
      await client.query(
        `SELECT id FROM public.${table} WHERE ${tenantColumn}=$1 AND id=$2 FOR UPDATE`,
        [input.dealerId, input.recordId],
      );
      const facts = (await readSignalReviewFacts(client, input.dealerId, input.channel)).find(
        (item) => item.source === input.source && item.recordId === input.recordId,
      );
      if (!facts)
        throw new SignalOperationError(
          404,
          "event_not_found",
          "No encontramos este evento en el dealer y canal elegidos.",
        );
      if (signalFingerprint(facts) !== input.expectedFingerprint) {
        throw new SignalOperationError(
          409,
          "event_changed",
          "El evento cambió; vuelve a cargarlo antes de conciliar.",
        );
      }
      const kind = reviewEvidenceKind(facts, input.outcome, input.reference);
      const replay = (
        await client.query<{ id: string }>(
          `SELECT id::text FROM public.commercial_signal_reconciliations
         WHERE tenant_id=$1 AND source=$2 AND event_record_id=$3 AND snapshot_fingerprint=$4
           AND outcome=$5 AND reference=$6 AND note=$7 AND actor_user_id=$8 AND id=$9::uuid
         ORDER BY revision DESC LIMIT 1`,
          [
            input.dealerId,
            input.source,
            input.recordId,
            input.expectedFingerprint,
            input.outcome,
            input.reference,
            input.note,
            user.id,
            facts.reviewId,
          ],
        )
      ).rows[0];
      if (replay && facts.frozen) return { id: replay.id, replayed: true };
      if (facts.reviewId !== input.expectedReviewId) {
        throw new SignalOperationError(
          409,
          "review_changed",
          "Otro operador revisó este evento; vuelve a cargar la evidencia antes de decidir.",
        );
      }
      await client.query(
        `UPDATE public.${table} SET delivery_review_required=true WHERE ${tenantColumn}=$1 AND id=$2`,
        [input.dealerId, input.recordId],
      );
      const frozen = (await readSignalReviewFacts(client, input.dealerId, input.channel)).find(
        (item) => item.source === input.source && item.recordId === input.recordId,
      )!;
      const result = (
        await client.query<{ id: string }>(
          `INSERT INTO public.commercial_signal_reconciliations
          (tenant_id,source,event_record_id,event_id,channel,emitter,outcome,evidence_kind,reference,note,snapshot_fingerprint,actor_user_id,actor_name)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id::text`,
          [
            input.dealerId,
            input.source,
            input.recordId,
            facts.eventId,
            facts.channel,
            facts.emitter,
            input.outcome,
            kind,
            input.reference,
            input.note,
            signalFingerprint(frozen),
            user.id,
            user.display_name,
          ],
        )
      ).rows[0]!;
      await this.audit(
        client,
        user,
        input.dealerId,
        "commercial_signal.reconciled",
        `Evento ${facts.eventId}: ${input.outcome}; evidencia ${kind}; sin reenviar.`,
        auditId,
      );
      return { id: result.id, replayed: false };
    });
  }

  private async inspect(client: PoolClient, choice: Choice) {
    const route = await this.route(client, choice.dealerId, choice.channel);
    const facts = await readSignalReviewFacts(client, choice.dealerId, choice.channel);
    const unresolved = facts.filter((item) => !isSignalReconciled(item));
    const comparedSignals = unresolved.filter((item) => item.source === "commercial").length;
    const unresolvedLegacy = unresolved.filter(
      (item) => item.source === "legacy" && item.status !== "sent",
    ).length;
    const sentLegacy = unresolved.filter(
      (item) => item.source === "legacy" && item.status === "sent",
    ).length;
    return {
      dealerId: choice.dealerId,
      channel: choice.channel,
      eventName: "LeadSubmitted",
      requestedEmitter: choice.emitter,
      currentEmitter: route?.selectedEmitter ?? null,
      currentVersion: route?.version ?? 0,
      route,
      comparedSignals,
      unresolvedLegacy,
      sentLegacy,
      reconciledSignals: facts.length - unresolved.length,
      blockers: [
        ...(comparedSignals ? ["commercial_signals_unresolved"] : []),
        ...(unresolvedLegacy ? ["legacy_capi_unresolved"] : []),
        ...(sentLegacy ? ["legacy_capi_sent_requires_reconciliation"] : []),
        ...(route?.deliveryEnabled ? ["delivery_not_paused"] : []),
      ],
      deliveryEnabled: false,
      contractStatus: "D-04 pendiente",
      requiresApproval: true,
    };
  }

  async preview(choice: Choice) {
    return withTenant(this.pool, choice.dealerId, async (client) => {
      await this.lock(client, choice.dealerId, choice.channel);
      return this.inspect(client, choice);
    });
  }

  async stage(choice: Choice, user: IdentityUser, auditId: string) {
    return withTenant(this.pool, choice.dealerId, async (client) => {
      await this.lock(client, choice.dealerId, choice.channel);
      const preview = await this.inspect(client, choice);
      if (preview.currentVersion !== choice.expectedVersion) {
        throw new SignalOperationError(
          409,
          "version_changed",
          "La selección cambió; vuelve a preparar la vista previa.",
        );
      }
      if (preview.currentEmitter === choice.emitter && !preview.route?.deliveryEnabled)
        return { route: preview.route!, replayed: true };
      if (preview.blockers.length)
        throw new SignalOperationError(
          422,
          "pending_reconciliation",
          "Conciliación pendiente; no se cambió la selección.",
        );
      const version = await this.nextVersion(
        client,
        choice.dealerId,
        choice.channel,
        preview.currentVersion,
      );
      const route = await this.saveRoute(
        client,
        choice.dealerId,
        choice.channel,
        choice.emitter,
        version,
        user.id,
      );
      const history = await this.appendHistory(
        client,
        choice.dealerId,
        choice.channel,
        "stage",
        preview.currentEmitter,
        choice.emitter,
        version,
        user,
        "Selección preparada; entrega desactivada.",
      );
      await this.audit(
        client,
        user,
        choice.dealerId,
        "commercial_signal.route_staged",
        `Emisor ${choice.emitter} preparado para ${choice.channel}/LeadSubmitted; entrega desactivada (v${version}).`,
        auditId,
      );
      return { route, history, replayed: false };
    });
  }

  async history(dealerId: string, channel: SignalChannel) {
    return withTenantSnapshot(this.pool, dealerId, async (client) => {
      const route = await this.route(client, dealerId, channel);
      const rows = (
        await client.query<History>(
          `SELECT ${HISTORY_FIELDS} FROM public.commercial_signal_route_history
         WHERE tenant_id=$1 AND channel=$2 ORDER BY version DESC LIMIT 50`,
          [dealerId, channel],
        )
      ).rows;
      return {
        items: rows.map((item, index) => ({
          ...item,
          canRollback:
            index === 0 && !route?.deliveryEnabled && (route?.version ?? 0) === item.version,
        })),
        route,
      };
    });
  }

  async rollback(
    dealerId: string,
    channel: SignalChannel,
    historyId: string,
    expectedVersion: number,
    note: string,
    user: IdentityUser,
    auditId: string,
  ) {
    return withTenant(this.pool, dealerId, async (client) => {
      await this.lock(client, dealerId, channel);
      const target = (
        await client.query<History>(
          `SELECT ${HISTORY_FIELDS} FROM public.commercial_signal_route_history WHERE tenant_id=$1 AND channel=$2 AND id=$3`,
          [dealerId, channel, historyId],
        )
      ).rows[0];
      if (!target)
        throw new SignalOperationError(
          404,
          "history_not_found",
          "No encontramos ese cambio en este dealer y canal.",
        );
      const current = await this.route(client, dealerId, channel);
      const replay = (
        await client.query<History>(
          `SELECT ${HISTORY_FIELDS} FROM public.commercial_signal_route_history WHERE tenant_id=$1 AND reverts_history_id=$2`,
          [dealerId, historyId],
        )
      ).rows[0];
      const latestVersion = (
        await client.query<{ version: number }>(
          "SELECT COALESCE(max(version),0)::int AS version FROM public.commercial_signal_route_history WHERE tenant_id=$1 AND channel=$2",
          [dealerId, channel],
        )
      ).rows[0]!.version;
      if (
        replay &&
        latestVersion === replay.version &&
        !current?.deliveryEnabled &&
        (current?.version === replay.version || (!current && replay.selectedEmitter === null))
      )
        return { route: current, history: replay, replayed: true };
      if (!current || current.version !== expectedVersion || current.version !== target.version) {
        throw new SignalOperationError(
          409,
          "version_changed",
          "Hay un cambio posterior; no se restauró una selección antigua.",
        );
      }
      const preview = await this.inspect(client, {
        dealerId,
        channel,
        emitter: target.previousEmitter ?? current.selectedEmitter,
        expectedVersion,
      });
      if (preview.blockers.length)
        throw new SignalOperationError(
          422,
          "pending_reconciliation",
          "Conciliación pendiente; no se restauró la selección.",
        );
      const version = await this.nextVersion(client, dealerId, channel, current.version);
      let route: Route | null = null;
      if (target.previousEmitter) {
        route = await this.saveRoute(
          client,
          dealerId,
          channel,
          target.previousEmitter,
          version,
          user.id,
        );
      } else {
        await client.query(
          "DELETE FROM public.commercial_signal_routes WHERE tenant_id=$1 AND channel=$2 AND event_name='LeadSubmitted' AND delivery_enabled=false",
          [dealerId, channel],
        );
      }
      const history = await this.appendHistory(
        client,
        dealerId,
        channel,
        "rollback",
        current.selectedEmitter,
        target.previousEmitter,
        version,
        user,
        note,
        historyId,
      );
      await this.audit(
        client,
        user,
        dealerId,
        "commercial_signal.route_rolled_back",
        `Selección anterior restaurada para ${channel}/LeadSubmitted; entrega desactivada (v${version}).`,
        auditId,
      );
      return { route, history, replayed: false };
    });
  }

  private async nextVersion(
    client: PoolClient,
    dealerId: string,
    channel: SignalChannel,
    current: number,
  ) {
    return (
      await client.query<{ version: number }>(
        `SELECT GREATEST(COALESCE(max(version),0),$3::int)+1 AS version FROM public.commercial_signal_route_history WHERE tenant_id=$1 AND channel=$2`,
        [dealerId, channel, current],
      )
    ).rows[0]!.version;
  }

  private async saveRoute(
    client: PoolClient,
    dealerId: string,
    channel: SignalChannel,
    emitter: SignalEmitter,
    version: number,
    userId: string,
  ) {
    return (
      await client.query<Route>(
        `INSERT INTO public.commercial_signal_routes (tenant_id,channel,event_name,selected_emitter,delivery_enabled,version,changed_by)
       VALUES ($1,$2,'LeadSubmitted',$3,false,$4,$5)
       ON CONFLICT (tenant_id,channel,event_name) DO UPDATE SET selected_emitter=EXCLUDED.selected_emitter,
         delivery_enabled=false,version=EXCLUDED.version,changed_by=EXCLUDED.changed_by,changed_at=now()
       RETURNING ${ROUTE_FIELDS}`,
        [dealerId, channel, emitter, version, userId],
      )
    ).rows[0]!;
  }

  private async appendHistory(
    client: PoolClient,
    dealerId: string,
    channel: SignalChannel,
    action: "stage" | "rollback",
    previous: SignalEmitter | null,
    selected: SignalEmitter | null,
    version: number,
    user: IdentityUser,
    note: string,
    reverts?: string,
  ) {
    return (
      await client.query<History>(
        `INSERT INTO public.commercial_signal_route_history
        (tenant_id,channel,action,previous_emitter,selected_emitter,version,actor_user_id,actor_name,note,reverts_history_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING ${HISTORY_FIELDS}`,
        [
          dealerId,
          channel,
          action,
          previous,
          selected,
          version,
          user.id,
          user.display_name,
          note,
          reverts ?? null,
        ],
      )
    ).rows[0]!;
  }

  private async audit(
    client: PoolClient,
    user: IdentityUser,
    dealerId: string,
    action: string,
    summary: string,
    referenceId: string,
  ) {
    const dealer = (
      await client.query<{ dealer_name: string | null }>(
        "SELECT dealer_name FROM public.tenants WHERE dealer_id=$1",
        [dealerId],
      )
    ).rows[0];
    await appendAudit(client, {
      actor: user,
      dealerId,
      dealerName: dealer?.dealer_name ?? null,
      category: "settings",
      action,
      summary,
      referenceId,
    });
  }
}
