import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import {
  withTenant,
  withTenantSnapshot,
} from "@/features/identity/infrastructure/persistence/postgres/tenant-transaction";
import {
  PilotError,
  evaluatePilot,
  pilotDefinitions,
  pilotFingerprint,
  pilotText,
  type PilotRecord,
  type PilotComparison,
  type PilotKind,
  type PilotRefs,
} from "./pilot-domain";
import { createPilotScenario, pilotKeys } from "./pilot-scenario";

type PilotRow = {
  id: string;
  case_key: string;
  title: string;
  refs: PilotRefs;
  original_routes: unknown[];
  state: "prepared" | "verified" | "needs_review" | "returned";
  version: number;
  created_at: string;
};

export class PilotRepository {
  constructor(private readonly pool: Pool) {}

  private async actor(client: PoolClient, actor: string) {
    if (process.env.NODE_ENV !== "development")
      throw new PilotError("APX-P01 solo admite ensayos QA locales.", 403);
    if (
      !(
        await client.query(
          "SELECT 1 FROM public.app_users WHERE id=$1 AND account_type='admin' AND status='active'",
          [actor],
        )
      ).rowCount
    )
      throw new PilotError("Solo el administrador global opera el ensayo.", 403);
  }

  private async lock(client: PoolClient, tenant: string, key: string) {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      `pilot-qa:${tenant}:${key}`,
    ]);
  }

  private async row(client: PoolClient, tenant: string, id: string): Promise<PilotRow> {
    const row = (
      await client.query<PilotRow>(
        "SELECT * FROM public.pilot_qa_runs WHERE tenant_id=$1 AND id=$2",
        [tenant, id],
      )
    ).rows[0];
    if (!row) throw new PilotError("No encontramos el ensayo de este dealer.", 404);
    return row;
  }

  private summary(row: PilotRow) {
    return {
      id: row.id,
      caseKey: row.case_key,
      title: row.title,
      state: row.state,
      version: row.version,
      createdAt: row.created_at,
      scope: "qa_only",
      productionReady: false,
    };
  }

  private async routes(client: PoolClient, tenant: string) {
    return (
      await client.query(
        "SELECT to_jsonb(r) AS data FROM public.commercial_signal_routes r WHERE tenant_id=$1 ORDER BY channel,event_name",
        [tenant],
      )
    ).rows.map((row) => row.data);
  }

  private async native(client: PoolClient, tenant: string, kind: PilotKind, key: string) {
    if (!Object.prototype.hasOwnProperty.call(pilotDefinitions, kind))
      throw new PilotError("Hay un tipo de evidencia no admitido.", 409);
    const definition = pilotDefinitions[kind];
    return (
      (
        await client.query(
          `SELECT to_jsonb(r) AS data FROM (SELECT ${definition.columns} FROM public.${definition.table} WHERE tenant_id=$1 AND ${definition.key}::text=$2) r`,
          [tenant, key],
        )
      ).rows[0]?.data ?? null
    );
  }

  private async safety(client: PoolClient, tenant: string, refs: PilotRefs) {
    const ids = pilotKeys(refs)
      .map((entry) => entry.key)
      .filter((id) => /^[a-f0-9-]{36}$/i.test(id));
    const row = (
      await client.query(
        `SELECT
      (SELECT count(*)::int FROM public.messages WHERE tenant_id=$1 AND conversation_id=$2 AND direction='outbound' AND id<>$3) AS "outboundMessages",
      (SELECT count(*)::int FROM public.messages WHERE tenant_id=$1 AND conversation_id=$2 AND provider_message_id IS NOT NULL) AS "providerReceipts",
      (SELECT count(*)::int FROM public.automation_event_outbox WHERE tenant_id=$1 AND entity_id=ANY($4::uuid[])) AS "automationEvents",
      (SELECT count(*)::int FROM public.capi_events WHERE dealer_id=$1 AND contact_id=$5) AS "legacyEvents",
      (SELECT count(*)::int FROM public.appointments WHERE tenant_id=$1 AND contact_id=$5 AND reminder_at IS NOT NULL) AS "activeReminders",
      (SELECT count(*)::int FROM public.commercial_signal_ledger WHERE tenant_id=$1 AND contact_id=$5) AS signals,
      (SELECT GREATEST(count(*)-1,0)::int FROM public.conversations WHERE tenant_id=$1 AND contact_id=$5) +
      (SELECT GREATEST(count(*)-1,0)::int FROM public.opportunities WHERE tenant_id=$1 AND contact_id=$5) +
      (SELECT GREATEST(count(*)-2,0)::int FROM public.appointments WHERE tenant_id=$1 AND contact_id=$5) +
      (SELECT GREATEST(count(*)-3,0)::int FROM public.messages WHERE tenant_id=$1 AND conversation_id=$2) +
      (SELECT GREATEST(count(*)-1,0)::int FROM public.crm_tasks WHERE tenant_id=$1 AND contact_id=$5) +
      (SELECT GREATEST(count(*)-2,0)::int FROM public.marketing_touchpoints WHERE tenant_id=$1 AND contact_id=$5) AS "unexpectedLinks"
      `,
        [tenant, refs.conversation, refs.humanReply, ids, refs.contact],
      )
    ).rows[0];
    return row as Record<string, number>;
  }

  private async inspect(client: PoolClient, tenant: string, run: PilotRow) {
    const records = (
      await client.query<PilotRecord>(
        "SELECT kind,record_key AS key,snapshot FROM public.pilot_qa_records WHERE tenant_id=$1 AND run_id=$2 ORDER BY kind,record_key",
        [tenant, run.id],
      )
    ).rows;
    const comparisons: PilotComparison[] = [];
    for (const record of records) {
      const actual = await this.native(client, tenant, record.kind, record.key);
      const changedFields = Object.keys(record.snapshot).filter(
        (field) =>
          pilotFingerprint(record.snapshot[field]) !== pilotFingerprint(actual?.[field] ?? null),
      );
      comparisons.push({
        ...record,
        actual,
        matches: pilotFingerprint(record.snapshot) === pilotFingerprint(actual),
        changedFields,
      });
    }
    const routes = await this.routes(client, tenant);
    const routesMatch = pilotFingerprint(routes) === pilotFingerprint(run.original_routes);
    const safety = await this.safety(client, tenant, run.refs);
    const evaluation = evaluatePilot(run.refs, comparisons, safety, routesMatch);
    const evidence = { comparisons, safety, routesMatch, routes, checks: evaluation.checks };
    return {
      ...evaluation,
      comparisons,
      safety,
      routesMatch,
      fingerprint: pilotFingerprint(evidence),
      evidence,
    };
  }

  private async lockEvidence(client: PoolClient, tenant: string, run: PilotRow) {
    await client.query("LOCK TABLE public.commercial_signal_routes IN SHARE MODE");
    const records = (
      await client.query<PilotRecord>(
        "SELECT kind,record_key AS key FROM public.pilot_qa_records WHERE tenant_id=$1 AND run_id=$2 ORDER BY kind,record_key",
        [tenant, run.id],
      )
    ).rows;
    for (const record of records) {
      if (!Object.prototype.hasOwnProperty.call(pilotDefinitions, record.kind))
        throw new PilotError("Tipo de evidencia no admitido.", 409);
      const definition = pilotDefinitions[record.kind];
      await client.query(
        `SELECT ${definition.key} FROM public.${definition.table} WHERE tenant_id=$1 AND ${definition.key}::text=$2 FOR UPDATE`,
        [tenant, record.key],
      );
    }
  }

  private async notify(client: PoolClient, tenant: string, run: string, version: number) {
    await client.query(
      `INSERT INTO public.crm_notifications(tenant_id,recipient_user_id,title,body,automation_reference_id)
      SELECT m.tenant_id,m.user_id,'APX-P01 QA · piloto integral',
       'El administrador actualizó el ensayo local. Consulta Configuración → Respaldo GHL → Piloto integral. No acredita corte real ni envíos a proveedores.',$2||m.user_id::text
      FROM public.user_tenant_memberships m JOIN public.app_users u ON u.id=m.user_id
      WHERE m.tenant_id=$1 AND m.role='manager' AND u.status='active'
      ON CONFLICT(tenant_id,automation_reference_id) DO NOTHING`,
      [tenant, `apx-p01-qa:${run}:${version}:`],
    );
  }

  async list(tenant: string) {
    return withTenantSnapshot(this.pool, tenant, async (client) =>
      (
        await client.query<PilotRow>(
          "SELECT * FROM public.pilot_qa_runs WHERE tenant_id=$1 ORDER BY created_at DESC,id LIMIT 50",
          [tenant],
        )
      ).rows.map((row) => this.summary(row)),
    );
  }

  async details(tenant: string, id: string) {
    return withTenantSnapshot(this.pool, tenant, async (client) => {
      const row = await this.row(client, tenant, id);
      const inspection = await this.inspect(client, tenant, row);
      const events = (
        await client.query(
          `SELECT e.id::text,e.version,e.action,e.fingerprint,e.matched,e.note,e.created_at AS "createdAt",u.display_name AS actor
        FROM public.pilot_qa_events e JOIN public.app_users u ON u.id=e.actor_id WHERE e.tenant_id=$1 AND e.run_id=$2 ORDER BY e.version DESC LIMIT 50`,
          [tenant, id],
        )
      ).rows;
      const { evidence: _evidence, ...result } = inspection;
      return {
        ...this.summary(row),
        refs: row.refs,
        ...result,
        events,
        canReturn: row.state === "verified" && inspection.matched,
        realReturnProven: false,
      };
    });
  }

  async prepare(tenant: string, actor: string, key: string, title: string) {
    const caseKey = pilotText(key, 80);
    const name = pilotText(title, 100);
    if (!/^qa-p01-[a-z0-9-]+$/.test(caseKey) || !name.startsWith("APX-P01 QA"))
      throw new PilotError("Identifica el caso como APX-P01 QA.");
    return withTenant(this.pool, tenant, async (client) => {
      await this.actor(client, actor);
      await this.lock(client, tenant, caseKey);
      const previous = (
        await client.query<PilotRow>(
          "SELECT * FROM public.pilot_qa_runs WHERE tenant_id=$1 AND case_key=$2",
          [tenant, caseKey],
        )
      ).rows[0];
      if (previous) {
        if (previous.title !== name)
          throw new PilotError("El origen ya identifica otro ensayo. Conservamos sus datos.", 409);
        return { id: previous.id, reused: true };
      }
      const id = randomUUID();
      const routes = await this.routes(client, tenant);
      const refs = await createPilotScenario(client, tenant, actor, id, name);
      await client.query(
        `INSERT INTO public.pilot_qa_runs(id,tenant_id,case_key,title,refs,original_routes,created_by)
        VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7)`,
        [id, tenant, caseKey, name, JSON.stringify(refs), JSON.stringify(routes), actor],
      );
      for (const record of pilotKeys(refs)) {
        const snapshot = await this.native(client, tenant, record.kind, record.key);
        if (!snapshot)
          throw new PilotError("No se completó el caso QA. Se revierte toda su preparación.", 409);
        await client.query(
          "INSERT INTO public.pilot_qa_records(tenant_id,run_id,kind,record_key,snapshot) VALUES ($1,$2,$3,$4,$5::jsonb)",
          [tenant, id, record.kind, record.key, JSON.stringify(snapshot)],
        );
      }
      const inspection = await this.inspect(client, tenant, await this.row(client, tenant, id));
      if (!inspection.matched)
        throw new PilotError(
          "El caso QA no conserva los vínculos o tiene actividad pendiente. No se guardó la preparación.",
          409,
        );
      await client.query(
        `INSERT INTO public.pilot_qa_events(tenant_id,run_id,version,action,fingerprint,matched,evidence,note,actor_id)
        VALUES ($1,$2,1,'prepare',$3,true,$4::jsonb,'Preparación sintética local; historial humano QA no enviado. Sin corte real.',$5)`,
        [tenant, id, inspection.fingerprint, JSON.stringify(inspection.evidence), actor],
      );
      await this.notify(client, tenant, id, 1);
      return { id, reused: false };
    });
  }

  async record(
    tenant: string,
    actor: string,
    id: string,
    action: "verify" | "return",
    expectedVersion: number,
    expectedFingerprint: string,
    note: string,
  ) {
    const reason = pilotText(note, 1000);
    if (reason.length < 10) throw new PilotError("Indica un motivo de al menos diez caracteres.");
    return withTenant(this.pool, tenant, async (client) => {
      await this.actor(client, actor);
      await this.lock(client, tenant, id);
      const run = await this.row(client, tenant, id);
      await this.lockEvidence(client, tenant, run);
      const inspection = await this.inspect(client, tenant, run);
      if (inspection.fingerprint !== expectedFingerprint)
        throw new PilotError(
          "La evidencia cambió. Actualiza y revisa el caso antes de continuar.",
          409,
        );
      const previous = (
        await client.query(
          "SELECT id::text,action,version,fingerprint,note,actor_id FROM public.pilot_qa_events WHERE tenant_id=$1 AND run_id=$2 ORDER BY version DESC LIMIT 1",
          [tenant, id],
        )
      ).rows[0];
      if (
        previous?.action === action &&
        previous.version === expectedVersion + 1 &&
        run.version === previous.version &&
        previous.fingerprint === expectedFingerprint &&
        previous.note === reason &&
        previous.actor_id === actor
      )
        return {
          id: previous.id,
          version: run.version,
          state: run.state,
          reused: true,
          matched: inspection.matched,
        };
      if (run.version !== expectedVersion || run.state === "returned")
        throw new PilotError("El ensayo ya cambió o retornó. Se conserva su historial.", 409);
      if (
        action === "return" &&
        (run.state !== "verified" ||
          !inspection.matched ||
          previous?.action !== "verify" ||
          previous.fingerprint !== inspection.fingerprint)
      )
        throw new PilotError(
          "Concilia primero el caso intacto, las rutas y la actividad pendiente. No se modifica ningún emisor.",
          409,
        );
      const state =
        action === "return" ? "returned" : inspection.matched ? "verified" : "needs_review";
      const version = run.version + 1;
      await client.query(
        "UPDATE public.pilot_qa_runs SET state=$3,version=$4,updated_at=now() WHERE tenant_id=$1 AND id=$2",
        [tenant, id, state, version],
      );
      const event = (
        await client.query<{ id: string }>(
          `INSERT INTO public.pilot_qa_events(tenant_id,run_id,version,action,fingerprint,matched,evidence,note,actor_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9) RETURNING id::text`,
          [
            tenant,
            id,
            version,
            action,
            inspection.fingerprint,
            inspection.matched,
            JSON.stringify(inspection.evidence),
            reason,
            actor,
          ],
        )
      ).rows[0]!;
      await this.notify(client, tenant, id, version);
      return { id: event.id, version, state, reused: false, matched: inspection.matched };
    });
  }
}
