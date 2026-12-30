import type { Pool, PoolClient } from "pg";
import {
  withTenant,
  withTenantSnapshot,
} from "@/features/identity/infrastructure/persistence/postgres/tenant-transaction";
import {
  CaptureError,
  inventoryPlan,
  normalizeCapture,
  parseInventory,
  text,
  type CaptureInventory,
} from "./capture-domain";

type BatchRow = {
  id: string;
  location_id: string;
  checksum: string;
  bundle: CaptureInventory;
  route_owner: "ghl" | "qa_alternative";
  route_version: number;
  created_at: string;
};

export class CaptureRepository {
  constructor(private readonly pool: Pool) {}

  private async actor(client: PoolClient, actor: string) {
    if (process.env.NODE_ENV !== "development")
      throw new CaptureError("Las operaciones APX-G09 están limitadas al ensayo local QA.", 403);
    if (
      !(
        await client.query(
          "SELECT 1 FROM public.app_users WHERE id=$1 AND account_type='admin' AND status='active'",
          [actor],
        )
      ).rowCount
    )
      throw new CaptureError("Solo el administrador global opera el ensayo.", 403);
  }

  private async lock(client: PoolClient, tenant: string, key: string) {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      `capture-qa:${tenant}:${key}`,
    ]);
  }

  private async batch(client: PoolClient, tenant: string, id: string): Promise<BatchRow> {
    const row = (
      await client.query<BatchRow>(
        "SELECT * FROM public.ghl_capture_batches WHERE tenant_id=$1 AND id=$2",
        [tenant, id],
      )
    ).rows[0];
    if (!row) throw new CaptureError("No encontramos el inventario de este dealer.", 404);
    return row;
  }

  private summary(row: BatchRow) {
    return {
      id: row.id,
      locationId: row.location_id,
      locationName: row.bundle.locationName,
      owner: row.route_owner,
      version: row.route_version,
      createdAt: row.created_at,
      deliveryEnabled: false,
      scope: "qa_only",
      ...inventoryPlan(row.bundle),
    };
  }

  private async notify(client: PoolClient, tenant: string, id: string, event: string) {
    await client.query(
      `INSERT INTO public.crm_notifications(tenant_id,recipient_user_id,title,body,automation_reference_id)
       SELECT m.tenant_id,m.user_id,$2,$3,$4||m.user_id::text
       FROM public.user_tenant_memberships m JOIN public.app_users u ON u.id=m.user_id
       WHERE m.tenant_id=$1 AND m.role='manager' AND u.status='active'
       ON CONFLICT(tenant_id,automation_reference_id) DO NOTHING`,
      [
        tenant,
        "APX-G09 QA · formularios y páginas",
        "El administrador registró un ensayo local. Consulta Configuración → Respaldo GHL → Formularios y páginas. No hubo redirecciones ni envíos externos.",
        `apx-g09-qa:${id}:${event}:`,
      ],
    );
  }

  async list(tenant: string) {
    return withTenantSnapshot(this.pool, tenant, async (client) => {
      const rows = (
        await client.query<BatchRow>(
          "SELECT * FROM public.ghl_capture_batches WHERE tenant_id=$1 ORDER BY created_at DESC,id LIMIT 50",
          [tenant],
        )
      ).rows;
      return rows.map((row) => this.summary(row));
    });
  }

  async preview(tenant: string, input: unknown) {
    const bundle = parseInventory(input, tenant);
    const plan = inventoryPlan(bundle);
    return withTenantSnapshot(this.pool, tenant, async (client) => {
      const previous = (
        await client.query<BatchRow>(
          "SELECT * FROM public.ghl_capture_batches WHERE tenant_id=$1 AND location_id=$2",
          [tenant, bundle.locationId],
        )
      ).rows[0];
      if (previous && previous.checksum !== plan.checksum) {
        plan.issues.push({ assetId: "inventory", code: "source_conflict" });
        plan.canRegister = false;
      }
      return { ...plan, bundle, previousId: previous?.id ?? null };
    });
  }

  async register(tenant: string, actor: string, input: unknown, checksum: string) {
    const bundle = parseInventory(input, tenant);
    const plan = inventoryPlan(bundle);
    if (!plan.canRegister || plan.checksum !== checksum)
      throw new CaptureError(
        "Revisa el mapeo, consentimiento e integridad de la vista previa.",
        409,
      );
    return withTenant(this.pool, tenant, async (client) => {
      await this.actor(client, actor);
      await this.lock(client, tenant, bundle.locationId);
      const previous = (
        await client.query<BatchRow>(
          "SELECT * FROM public.ghl_capture_batches WHERE tenant_id=$1 AND location_id=$2",
          [tenant, bundle.locationId],
        )
      ).rows[0];
      if (previous) {
        if (previous.checksum !== checksum)
          throw new CaptureError(
            "Ese origen ya tiene otro contenido. Conservamos el inventario existente.",
            409,
          );
        return { id: previous.id, reused: true };
      }
      const created = await client.query<{ id: string }>(
        `INSERT INTO public.ghl_capture_batches(tenant_id,location_id,checksum,bundle,created_by)
         VALUES ($1,$2,$3,$4::jsonb,$5) RETURNING id::text`,
        [tenant, bundle.locationId, checksum, JSON.stringify(bundle), actor],
      );
      const id = created.rows[0]!.id;
      await this.notify(client, tenant, id, "registered");
      return { id, reused: false };
    });
  }

  private async readiness(client: PoolClient, tenant: string, row: BatchRow) {
    const captured = (
      await client.query<{ form_id: string; page_id: string | null }>(
        "SELECT form_id,page_id FROM public.ghl_capture_submissions WHERE tenant_id=$1 AND batch_id=$2",
        [tenant, row.id],
      )
    ).rows;
    return row.bundle.assets
      .filter(
        (asset) =>
          asset.inUse &&
          !captured.some((capture) =>
            asset.kind === "form" ? capture.form_id === asset.id : capture.page_id === asset.id,
          ),
      )
      .map((asset) => asset.id);
  }

  async details(tenant: string, id: string) {
    return withTenantSnapshot(this.pool, tenant, async (client) => {
      const row = await this.batch(client, tenant, id);
      const captures = (
        await client.query(
          `SELECT s.id::text,s.request_id AS "requestId",s.form_id AS "formId",s.page_id AS "pageId",
          s.contact_id::text AS "contactId",s.original,s.alternative,s.normalized,s.comparison,
          s.route_owner AS owner,s.route_version AS version,s.created_at AS "createdAt",u.display_name AS actor
         FROM public.ghl_capture_submissions s JOIN public.app_users u ON u.id=s.captured_by
         WHERE s.tenant_id=$1 AND s.batch_id=$2 ORDER BY s.created_at DESC,s.id LIMIT 50`,
          [tenant, id],
        )
      ).rows;
      const history = (
        await client.query(
          `SELECT h.id::text,h.action,h.version,h.previous_owner AS "previousOwner",h.selected_owner AS "selectedOwner",
          h.note,h.created_at AS "createdAt",u.display_name AS actor
         FROM public.ghl_capture_history h JOIN public.app_users u ON u.id=h.actor_id
         WHERE h.tenant_id=$1 AND h.batch_id=$2 ORDER BY h.version DESC LIMIT 50`,
          [tenant, id],
        )
      ).rows;
      return {
        ...this.summary(row),
        bundle: row.bundle,
        captures,
        history,
        missingAssets: await this.readiness(client, tenant, row),
        recentLimit: 50,
        externalActions: 0,
      };
    });
  }

  async rehearse(tenant: string, actor: string, id: string, input: unknown, version: number) {
    return withTenant(this.pool, tenant, async (client) => {
      await this.actor(client, actor);
      await this.lock(client, tenant, id);
      const row = await this.batch(client, tenant, id);
      const capture = normalizeCapture(row.bundle, input);
      const previous = (
        await client.query(
          "SELECT id::text,contact_id::text,fingerprint FROM public.ghl_capture_submissions WHERE tenant_id=$1 AND batch_id=$2 AND request_id=$3",
          [tenant, id, capture.requestId],
        )
      ).rows[0];
      if (previous) {
        if (previous.fingerprint !== capture.fingerprint)
          throw new CaptureError(
            "El ID de captura ya contiene otros datos o consentimientos. Conservamos el original.",
            409,
          );
        return {
          id: previous.id,
          contactId: previous.contact_id,
          reused: true,
          matched: true,
          externalActions: 0,
        };
      }
      if (row.route_version !== version)
        throw new CaptureError(
          "La selección cambió. Actualiza antes de ensayar otra captura.",
          409,
        );
      if (!capture.matched)
        throw new CaptureError(
          "La alternativa no conserva todos los campos, el origen y el consentimiento.",
          409,
        );
      await client.query("SELECT set_config('app.history_import','true',true)");
      const contact = (
        await client.query<{ id: string }>(
          `INSERT INTO public.contacts(tenant_id,provider_contact_id,display_name,email,phone,preferred_language,consent_state)
         VALUES ($1,$2,$3,$4,$5,'es','unknown') RETURNING id::text`,
          [
            tenant,
            `manual:qa-permanent:apx-g09:${id}:${capture.requestId}`,
            `APX-G09 QA · ${capture.normalized.fields.fullName}`,
            capture.normalized.fields.email ?? null,
            capture.normalized.fields.phone ?? null,
          ],
        )
      ).rows[0]!;
      const created = (
        await client.query<{ id: string }>(
          `INSERT INTO public.ghl_capture_submissions
         (tenant_id,batch_id,request_id,form_id,page_id,fingerprint,contact_id,original,alternative,normalized,comparison,route_owner,route_version,captured_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10::jsonb,$11::jsonb,$12,$13,$14) RETURNING id::text`,
          [
            tenant,
            id,
            capture.requestId,
            capture.normalized.sourceFormId,
            capture.normalized.sourcePageId,
            capture.fingerprint,
            contact.id,
            JSON.stringify(capture.original),
            JSON.stringify(capture.alternative),
            JSON.stringify(capture.normalized),
            JSON.stringify(capture.comparison),
            row.route_owner,
            row.route_version,
            actor,
          ],
        )
      ).rows[0]!;
      return {
        id: created.id,
        contactId: contact.id,
        reused: false,
        matched: true,
        externalActions: 0,
      };
    });
  }

  async select(
    tenant: string,
    actor: string,
    id: string,
    action: "prepare" | "return",
    version: number,
    note: string,
  ) {
    const reason = text(note, 1000);
    if (reason.length < 10) throw new CaptureError("Indica un motivo de al menos diez caracteres.");
    return withTenant(this.pool, tenant, async (client) => {
      await this.actor(client, actor);
      await this.lock(client, tenant, id);
      const row = await this.batch(client, tenant, id);
      const target = action === "prepare" ? "qa_alternative" : "ghl";
      const last = (
        await client.query(
          "SELECT id::text,action,version,note FROM public.ghl_capture_history WHERE tenant_id=$1 AND batch_id=$2 ORDER BY version DESC LIMIT 1",
          [tenant, id],
        )
      ).rows[0];
      if (
        last &&
        last.action === action &&
        last.version === row.route_version &&
        version + 1 === row.route_version &&
        last.note === reason
      )
        return {
          id: last.id,
          version: row.route_version,
          owner: row.route_owner,
          reused: true,
          deliveryEnabled: false,
        };
      if (row.route_version !== version || row.route_owner === target)
        throw new CaptureError(
          "La selección cambió o ya está preparada. Actualiza antes de continuar.",
          409,
        );
      if (action === "prepare" && (await this.readiness(client, tenant, row)).length)
        throw new CaptureError(
          "Faltan ensayos de captura y consentimiento para activos en uso.",
          409,
        );
      const next = version + 1;
      await client.query(
        "UPDATE public.ghl_capture_batches SET route_owner=$3,route_version=$4,updated_at=now() WHERE tenant_id=$1 AND id=$2",
        [tenant, id, target, next],
      );
      const history = (
        await client.query<{ id: string }>(
          `INSERT INTO public.ghl_capture_history(tenant_id,batch_id,action,version,previous_owner,selected_owner,actor_id,note)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id::text`,
          [tenant, id, action, next, row.route_owner, target, actor, reason],
        )
      ).rows[0]!;
      await this.notify(client, tenant, id, `route-${next}`);
      return {
        id: history.id,
        version: next,
        owner: target,
        reused: false,
        deliveryEnabled: false,
      };
    });
  }
}
