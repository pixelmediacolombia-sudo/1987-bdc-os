import type { Pool, PoolClient } from "pg";
import { withTenant } from "@/features/identity/infrastructure/persistence/postgres/tenant-transaction";
import {
  compileWorkflow,
  fingerprint,
  sourceBundle,
  verifyParity,
  qaInventory,
  WorkflowMigrationError,
  type SourceWorkflow,
} from "./workflow-migration.domain";

type Item = {
  id: string;
  tenant_id: string;
  location_id: string;
  location_name: string;
  source_id: string;
  source_revision: string;
  source_status: string;
  source_definition: SourceWorkflow;
  source_checksum: string;
  workflow_id: string | null;
  revision: number;
  owner: string;
  approved_revision: number | null;
  validation: any;
  updated_at: string;
};
type Native = {
  draft_definition: any;
  draft_revision: number;
  published_definition: any;
  published_revision: number | null;
  name: string;
};
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

export class WorkflowMigrationRepository {
  constructor(private readonly pool: Pool) {}

  async list(tenant: string) {
    return withTenant(this.pool, tenant, async (c) =>
      (
        await c.query(
          `SELECT i.*,w.draft_revision,w.published_revision FROM public.workflow_migration_items i LEFT JOIN public.automation_workflows w ON w.tenant_id=i.tenant_id AND w.id=i.workflow_id WHERE i.tenant_id=$1 ORDER BY i.updated_at DESC,i.id`,
          [tenant],
        )
      ).rows.map((row) => this.serialize(row)),
    );
  }

  async details(tenant: string, id: string) {
    return withTenant(this.pool, tenant, async (c) => {
      const row = (
        await c.query(
          "SELECT * FROM public.workflow_migration_items WHERE tenant_id=$1 AND id=$2",
          [tenant, id],
        )
      ).rows[0];
      if (!row) throw new WorkflowMigrationError("No encontramos este workflow de origen.", 404);
      const native = row.workflow_id
        ? (
            await c.query(
              "SELECT draft_definition,draft_revision,published_definition,published_revision,name FROM public.automation_workflows WHERE tenant_id=$1 AND id=$2",
              [tenant, row.workflow_id],
            )
          ).rows[0]
        : null;
      const history = (
        await c.query(
          'SELECT id,action,item_revision AS revision,created_at AS "createdAt",snapshot FROM public.workflow_migration_history WHERE tenant_id=$1 AND item_id=$2 ORDER BY created_at DESC,id DESC LIMIT 100',
          [tenant, id],
        )
      ).rows;
      return {
        item: this.serialize({ ...row, ...(native ?? {}) }),
        definition: native?.draft_definition ?? null,
        history,
      };
    });
  }

  async demo(tenant: string, actor: string) {
    const advisor = await withTenant(
      this.pool,
      tenant,
      async (c) =>
        (
          await c.query(
            "SELECT u.id FROM public.app_users u JOIN public.user_tenant_memberships m ON m.user_id=u.id WHERE m.tenant_id=$1 AND m.role='advisor' AND u.email='qa.meta.asesor@hgs.test' AND u.status='active'",
            [tenant],
          )
        ).rows[0],
    );
    if (!advisor)
      throw new WorkflowMigrationError(
        "La preparación QA requiere el dealer y asesor QA existentes.",
        409,
      );
    return this.capture(tenant, actor, qaInventory(tenant, advisor.id));
  }

  async capture(tenant: string, actor: string, input: unknown) {
    const b = sourceBundle(input);
    return withTenant(this.pool, tenant, async (c) => {
      await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
        `workflow-inventory:${tenant}:${b.locationId}`,
      ]);
      let created = 0;
      for (const source of b.workflows) {
        const checksum = fingerprint({ locationId: b.locationId, source });
        const prior = (
          await c.query<Item>(
            "SELECT * FROM public.workflow_migration_items WHERE tenant_id=$1 AND location_id=$2 AND source_id=$3",
            [tenant, b.locationId, source.id],
          )
        ).rows[0];
        if (prior) {
          if (prior.source_checksum !== checksum)
            throw new WorkflowMigrationError(
              "El origen ya tiene otra captura. Conservamos sus revisiones y cambios manuales.",
              409,
            );
          continue;
        }
        const item = (
          await c.query<Item>(
            `INSERT INTO public.workflow_migration_items(tenant_id,location_id,location_name,source_id,source_revision,source_status,source_definition,source_checksum,created_by) VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9) RETURNING *`,
            [
              tenant,
              b.locationId,
              b.locationName,
              source.id,
              source.revision,
              source.status,
              JSON.stringify(source),
              checksum,
              actor,
            ],
          )
        ).rows[0]!;
        await this.history(c, item, actor, "inventory", null, null, null);
        created++;
      }
      return { created, reused: b.workflows.length - created };
    });
  }

  async command(
    tenant: string,
    actor: string,
    id: string,
    action: "rebuild" | "validate" | "activate" | "pause" | "rollback",
    body: any,
  ) {
    if (
      !body ||
      body.confirm !== true ||
      !uuid.test(body.requestKey ?? "") ||
      !Number.isSafeInteger(body.expectedRevision) ||
      body.expectedRevision < 1 ||
      Object.keys(body).some(
        (k) =>
          ![
            "confirm",
            "requestKey",
            "expectedRevision",
            "sourceDisabledConfirmed",
            "historyId",
            "expectedWorkflowRevision",
          ].includes(k),
      )
    )
      throw new WorkflowMigrationError("Confirma la operación con su revisión vigente.");
    return withTenant(this.pool, tenant, async (c) => {
      await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
        `workflow-item:${tenant}:${id}`,
      ]);
      const hash = fingerprint({ id, action, body });
      const replay = (
        await c.query(
          "SELECT request_hash FROM public.workflow_migration_history WHERE tenant_id=$1 AND request_key=$2",
          [tenant, body.requestKey],
        )
      ).rows[0];
      if (replay) {
        if (replay.request_hash !== hash)
          throw new WorkflowMigrationError("La solicitud ya se usó para otra operación.", 409);
        return { reused: true };
      }
      const item = (
        await c.query<Item>(
          "SELECT * FROM public.workflow_migration_items WHERE tenant_id=$1 AND id=$2 FOR UPDATE",
          [tenant, id],
        )
      ).rows[0];
      if (!item) throw new WorkflowMigrationError("No encontramos este origen.", 404);
      if (item.revision !== body.expectedRevision)
        throw new WorkflowMigrationError("La revisión cambió. Actualiza antes de continuar.", 409);
      if (item.workflow_id)
        await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
          `workflow-migration:${tenant}:${item.workflow_id}`,
        ]);
      let native: Native | null = item.workflow_id
        ? ((
            await c.query<Native>(
              "SELECT draft_definition,draft_revision,published_definition,published_revision,name FROM public.automation_workflows WHERE tenant_id=$1 AND id=$2 FOR UPDATE",
              [tenant, item.workflow_id],
            )
          ).rows[0] ?? null)
        : null;
      if (action === "rebuild") {
        if (native)
          throw new WorkflowMigrationError(
            "El borrador ya existe. Revisa sus cambios en Flow Builder.",
            409,
          );
        const built = compileWorkflow(item.location_id, item.source_definition);
        if (built.issues.length) throw new WorkflowMigrationError(built.issues.join(" "), 409);
        await this.advisors(c, tenant, built.definition);
        const row = (
          await c.query(
            `INSERT INTO public.automation_workflows(tenant_id,name,draft_definition,created_by_user_id,updated_by_user_id) VALUES($1,$2,$3::jsonb,$4,$4) RETURNING id`,
            [tenant, item.source_definition.name, JSON.stringify(built.definition), actor],
          )
        ).rows[0]!;
        item.workflow_id = row.id;
        item.owner = "ghl";
        native = {
          name: item.source_definition.name,
          draft_definition: built.definition,
          draft_revision: 1,
          published_definition: null,
          published_revision: null,
        };
      } else {
        if (!native || !item.workflow_id)
          throw new WorkflowMigrationError("Reconstruye el borrador antes de continuar.", 409);
        if (action === "validate") {
          const check = verifyParity(
            item.location_id,
            item.source_definition,
            native.draft_definition,
          );
          if (check.passed) await this.advisors(c, tenant, native.draft_definition);
          item.validation = { ...check, draftRevision: native.draft_revision };
        } else if (action === "activate") {
          if (body.sourceDisabledConfirmed !== true)
            throw new WorkflowMigrationError(
              "Confirma que el ejecutor de origen QA está detenido.",
            );
          await this.advisors(c, tenant, native.draft_definition);
          const check = verifyParity(
            item.location_id,
            item.source_definition,
            native.draft_definition,
          );
          if (
            !item.validation?.passed ||
            item.validation.draftRevision !== native.draft_revision ||
            !check.passed
          )
            throw new WorkflowMigrationError(
              "Valida esta revisión y sus casos antes de activar HGS QA.",
              409,
            );
          await this.cancel(c, tenant, item.workflow_id);
          await c.query(
            "UPDATE public.automation_workflows SET published_definition=draft_definition,published_revision=draft_revision,updated_by_user_id=$3,updated_at=now() WHERE tenant_id=$1 AND id=$2",
            [tenant, item.workflow_id, actor],
          );
          item.owner = "hgs";
          item.approved_revision = native.draft_revision;
          native.published_definition = native.draft_definition;
          native.published_revision = native.draft_revision;
        } else if (action === "pause") {
          await this.cancel(c, tenant, item.workflow_id);
          item.owner = "ghl";
          item.approved_revision = null;
        } else {
          if (
            !uuid.test(body.historyId ?? "") ||
            body.expectedWorkflowRevision !== native.draft_revision
          )
            throw new WorkflowMigrationError(
              "Confirma la revisión actual y una versión del historial.",
              409,
            );
          const snapshot = (
            await c.query(
              "SELECT snapshot FROM public.workflow_migration_history WHERE tenant_id=$1 AND item_id=$2 AND id=$3",
              [tenant, id, body.historyId],
            )
          ).rows[0]?.snapshot;
          if (!snapshot?.definition)
            throw new WorkflowMigrationError(
              "Esa versión no tiene un borrador para restaurar.",
              409,
            );
          // Restore as a new, inactive draft; never replay previous effects or reset round-robin cursors.
          const check = verifyParity(item.location_id, item.source_definition, snapshot.definition);
          if (!check.passed)
            throw new WorkflowMigrationError(
              "La versión no conserva la correspondencia con el origen.",
              409,
            );
          await this.cancel(c, tenant, item.workflow_id);
          await c.query(
            "UPDATE public.automation_workflows SET draft_definition=$3::jsonb,name=$4,draft_revision=draft_revision+1,published_definition=NULL,published_revision=NULL,updated_by_user_id=$5,updated_at=now() WHERE tenant_id=$1 AND id=$2",
            [
              tenant,
              item.workflow_id,
              JSON.stringify(snapshot.definition),
              snapshot.definition.name,
              actor,
            ],
          );
          native = {
            ...native,
            draft_definition: snapshot.definition,
            draft_revision: native.draft_revision + 1,
            published_definition: null,
            published_revision: null,
          };
          item.owner = "paused";
          item.approved_revision = null;
          item.validation = null;
        }
      }
      item.revision++;
      await c.query(
        "UPDATE public.workflow_migration_items SET workflow_id=$3,revision=$4,owner=$5,approved_revision=$6,validation=$7::jsonb,updated_at=now() WHERE tenant_id=$1 AND id=$2",
        [
          tenant,
          id,
          item.workflow_id,
          item.revision,
          item.owner,
          item.approved_revision,
          JSON.stringify(item.validation),
        ],
      );
      await this.history(c, item, actor, action, body.requestKey, hash, native);
      return { reused: false };
    });
  }

  private async advisors(c: PoolClient, tenant: string, definition: any) {
    const ids = [
      ...new Set<string>(
        definition.nodes.flatMap((n: any) =>
          n.type === "conversation.assign_round_robin"
            ? n.config.advisorIds
            : n.type === "task.create" && n.config.assignedUserId
              ? [n.config.assignedUserId]
              : [],
        ),
      ),
    ];
    if (!ids.length) return;
    const valid = await c.query(
      "SELECT m.user_id FROM public.user_tenant_memberships m JOIN public.app_users u ON u.id=m.user_id WHERE m.tenant_id=$1 AND m.user_id=ANY($2::uuid[]) AND m.role='advisor' AND u.status='active' AND u.account_type='user'",
      [tenant, ids],
    );
    if (valid.rows.length !== ids.length)
      throw new WorkflowMigrationError(
        "Todos los asesores deben estar activos en este dealer.",
        409,
      );
  }

  private async cancel(c: PoolClient, tenant: string, workflow: string) {
    const uncertain = await c.query(
      "SELECT 1 FROM public.automation_message_deliveries d JOIN public.automation_runs r ON r.tenant_id=d.tenant_id AND r.id=d.run_id WHERE r.tenant_id=$1 AND r.workflow_id=$2 AND d.status IN('processing','uncertain') LIMIT 1",
      [tenant, workflow],
    );
    if (uncertain.rowCount)
      throw new WorkflowMigrationError(
        "Hay una entrega en curso o incierta. Concíliala antes de cambiar el ejecutor.",
        409,
      );
    await c.query(
      "UPDATE public.automation_message_deliveries d SET status='suppressed',last_error='workflow_migration_control' FROM public.automation_runs r WHERE r.tenant_id=d.tenant_id AND r.id=d.run_id AND r.tenant_id=$1 AND r.workflow_id=$2 AND d.status='pending'",
      [tenant, workflow],
    );
    await c.query(
      "UPDATE public.automation_runs SET status='cancelled',lock_token=NULL,locked_at=NULL,finished_at=now(),updated_at=now(),last_error='workflow_migration_control' WHERE tenant_id=$1 AND workflow_id=$2 AND status IN('queued','running','waiting')",
      [tenant, workflow],
    );
  }

  private history(
    c: PoolClient,
    item: Item,
    actor: string,
    action: string,
    key: string | null,
    hash: string | null,
    native: Native | null,
  ) {
    return c.query(
      "INSERT INTO public.workflow_migration_history(tenant_id,item_id,action,item_revision,actor_id,snapshot,request_key,request_hash) VALUES($1,$2,$3,$4,$5,$6::jsonb,$7,$8)",
      [
        item.tenant_id,
        item.id,
        action,
        item.revision,
        actor,
        JSON.stringify({
          sourceChecksum: item.source_checksum,
          sourceRevision: item.source_revision,
          owner: item.owner,
          approvedRevision: item.approved_revision,
          validation: item.validation,
          definition: native?.draft_definition ?? null,
          draftRevision: native?.draft_revision ?? null,
          publishedRevision: native?.published_revision ?? null,
        }),
        key,
        hash,
      ],
    );
  }

  private serialize(row: any) {
    const built = compileWorkflow(row.location_id, row.source_definition);
    return {
      id: row.id,
      name: row.source_definition.name,
      locationName: row.location_name,
      sourceId: row.source_id,
      sourceRevision: row.source_revision,
      sourceStatus: row.source_status,
      kind: "qa",
      revision: row.revision,
      owner: row.owner,
      workflowId: row.workflow_id,
      draftRevision: row.draft_revision ?? null,
      publishedRevision: row.published_revision ?? null,
      approvedRevision: row.approved_revision,
      issues: built.issues,
      validation: row.validation,
      steps: row.source_definition.steps.map((s: SourceWorkflow["steps"][number]) => ({
        id: s.id,
        type: s.type,
      })),
      updatedAt: row.updated_at,
    };
  }
}
