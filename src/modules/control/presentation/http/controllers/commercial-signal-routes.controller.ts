import type { Request, Response } from "express";
import type { Pool, PoolClient } from "pg";
import {
  UUID,
  dealerUser,
  withTenant,
} from "@/features/contacts/presentation/http/contacts.route-helpers";
import { isTenantManager } from "@/features/identity/application/tenant-membership.service";
import {
  appendAudit,
  auditReference,
} from "@/features/identity/presentation/http/routes/route-helpers";

type Channel = "whatsapp" | "messenger" | "instagram";
type Emitter = "ghl" | "hgs_direct";
type Route = {
  channel: Channel;
  eventName: string;
  selectedEmitter: Emitter;
  deliveryEnabled: boolean;
  version: number;
  changedAt: Date;
};
type Choice = { dealerId: string; channel: Channel; emitter: Emitter; expectedVersion: number };

const CHANNELS = new Set(["whatsapp", "messenger", "instagram"]);
const EMITTERS = new Set(["ghl", "hgs_direct"]);
const FIELDS = `channel,event_name AS "eventName",selected_emitter AS "selectedEmitter",
  delivery_enabled AS "deliveryEnabled",version,changed_at AS "changedAt"`;

export class CommercialSignalRoutesController {
  constructor(private readonly pool: Pool) {}

  async list(request: Request, response: Response): Promise<void> {
    try {
      const dealerId = typeof request.query.dealerId === "string" ? request.query.dealerId : "";
      if (!(await this.manager(request, response, dealerId))) return;
      const routes = await withTenant(
        this.pool,
        dealerId,
        async (client) =>
          (
            await client.query<Route>(
              `SELECT ${FIELDS} FROM public.commercial_signal_routes WHERE tenant_id=$1 AND event_name='LeadSubmitted' ORDER BY channel`,
              [dealerId],
            )
          ).rows,
      );
      response.json({ routes, deliveryEnabled: false });
    } catch {
      if (!response.headersSent)
        response.status(500).json({ error: "No pudimos cargar los emisores." });
    }
  }

  async preview(request: Request, response: Response): Promise<void> {
    try {
      const choice = this.choice(request, response);
      if (!choice || !(await this.manager(request, response, choice.dealerId))) return;
      const preview = await withTenant(this.pool, choice.dealerId, (client) =>
        this.inspect(client, choice),
      );
      response.json(preview);
    } catch {
      if (!response.headersSent)
        response.status(500).json({ error: "No pudimos preparar la vista previa." });
    }
  }

  async stage(request: Request, response: Response): Promise<void> {
    try {
      const choice = this.choice(request, response);
      if (!choice) return;
      const user = await this.manager(request, response, choice.dealerId);
      if (!user) return;
      const result = await withTenant(this.pool, choice.dealerId, async (client) => {
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
          `commercial-route:${choice.dealerId}:${choice.channel}:LeadSubmitted`,
        ]);
        const preview = await this.inspect(client, choice);
        if (preview.currentVersion !== choice.expectedVersion)
          return { conflict: "version" as const, preview };
        if (preview.currentEmitter === choice.emitter)
          return { route: preview.route, replayed: true };
        if (preview.blockers.length) return { conflict: "blocked" as const, preview };
        const saved = await client.query<Route>(
          `INSERT INTO public.commercial_signal_routes
             (tenant_id,channel,event_name,selected_emitter,delivery_enabled,version,changed_by)
           VALUES ($1,$2,'LeadSubmitted',$3,false,1,$4)
           ON CONFLICT (tenant_id,channel,event_name) DO UPDATE SET
             selected_emitter=EXCLUDED.selected_emitter,delivery_enabled=false,
             version=commercial_signal_routes.version+1,changed_by=EXCLUDED.changed_by,changed_at=now()
           WHERE commercial_signal_routes.version=$5 AND commercial_signal_routes.delivery_enabled=false
           RETURNING ${FIELDS}`,
          [choice.dealerId, choice.channel, choice.emitter, user.id, choice.expectedVersion],
        );
        const route = saved.rows[0];
        if (!route) return { conflict: "version" as const, preview };
        const tenant = await client.query<{ dealer_name: string | null }>(
          "SELECT dealer_name FROM public.tenants WHERE dealer_id=$1",
          [choice.dealerId],
        );
        await appendAudit(client, {
          actor: user,
          dealerId: choice.dealerId,
          dealerName: tenant.rows[0]?.dealer_name ?? null,
          category: "settings",
          action: "commercial_signal.route_staged",
          summary: `Emisor ${choice.emitter} preparado para ${choice.channel}/LeadSubmitted; entrega desactivada (v${route.version}).`,
          referenceId: auditReference(request),
        });
        return { route, replayed: false };
      });
      if ("conflict" in result) {
        response.status(result.conflict === "version" ? 409 : 422).json(result);
        return;
      }
      response.json(result);
    } catch {
      if (!response.headersSent)
        response.status(500).json({ error: "No pudimos preparar el emisor." });
    }
  }

  private async inspect(client: PoolClient, choice: Choice) {
    const route =
      (
        await client.query<Route>(
          `SELECT ${FIELDS} FROM public.commercial_signal_routes
        WHERE tenant_id=$1 AND channel=$2 AND event_name='LeadSubmitted'`,
          [choice.dealerId, choice.channel],
        )
      ).rows[0] ?? null;
    const ledger = await client.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM public.commercial_signal_ledger
        WHERE tenant_id=$1 AND event_name='LeadSubmitted' AND (channel=$2 OR channel IS NULL)
          AND status IN ('compared','sent','failed')`,
      [choice.dealerId, choice.channel],
    );
    const legacy = await client.query<{ unresolved: number; sent: number }>(
      `SELECT COUNT(*) FILTER (WHERE status IN ('pending','failed','abandoned','needs_attribution_review'))::int AS unresolved,
              COUNT(*) FILTER (WHERE status='sent')::int AS sent FROM public.capi_events
        WHERE dealer_id=$1 AND event_name IN ('LeadSubmitted','QualifiedLead')`,
      [choice.dealerId],
    );
    const comparedSignals = ledger.rows[0]?.count ?? 0;
    const unresolvedLegacy = legacy.rows[0]?.unresolved ?? 0;
    const sentLegacy = legacy.rows[0]?.sent ?? 0;
    const blockers = [
      ...(comparedSignals ? ["commercial_signals_unresolved"] : []),
      ...(unresolvedLegacy ? ["legacy_capi_unresolved"] : []),
      ...(sentLegacy ? ["legacy_capi_sent_requires_reconciliation"] : []),
    ];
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
      blockers,
      deliveryEnabled: false,
      contractStatus: "D-04 pendiente",
      requiresApproval: true,
    };
  }

  private choice(request: Request, response: Response): Choice | undefined {
    const body = request.body;
    if (
      !body ||
      Object.keys(body).some(
        (key) => !["dealerId", "channel", "emitter", "expectedVersion"].includes(key),
      ) ||
      typeof body.dealerId !== "string" ||
      !UUID.test(body.dealerId) ||
      !CHANNELS.has(body.channel) ||
      !EMITTERS.has(body.emitter) ||
      !Number.isInteger(body.expectedVersion) ||
      body.expectedVersion < 0
    ) {
      response.status(400).json({ error: "Revisa dealer, canal, emisor y versión." });
      return undefined;
    }
    return body as Choice;
  }

  private async manager(request: Request, response: Response, dealerId: string) {
    const user = await dealerUser(this.pool, request, response);
    if (!user) return undefined;
    if (!UUID.test(dealerId)) {
      response.status(400).json({ error: "El dealer no es válido." });
      return undefined;
    }
    if (!(await isTenantManager(this.pool, user.id, dealerId))) {
      response.status(403).json({ error: "Solo el gestor del dealer puede preparar emisores." });
      return undefined;
    }
    return user;
  }
}
