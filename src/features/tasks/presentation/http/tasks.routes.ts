import express from "express";
import type { Pool } from "pg";
import {
  activeSession,
  appendAudit,
  auditReference,
  type IdentityUser,
} from "@/features/identity/presentation/http/routes/route-helpers";
import {
  isTenantMember,
  isTenantAdvisor,
} from "@/features/identity/application/tenant-membership.service";
import { withTenant } from "@/features/identity/infrastructure/persistence/postgres/tenant-transaction";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TASK_COLUMNS = `t.id::text AS id,t.tenant_id::text AS "dealerId",t.contact_id::text AS "contactId",
  t.source_entity_type AS "sourceEntityType",t.source_entity_id::text AS "sourceEntityId",t.title,t.description,t.status,
  t.assigned_user_id::text AS "assignedUserId",u.display_name AS "assignedUserName",t.due_at AS "dueAt",
  t.created_at AS "createdAt",t.updated_at AS "updatedAt",t.completed_at AS "completedAt",
  COALESCE(NULLIF(c.display_name,''),c.phone,c.email) AS "contactName"`;

async function dealerUser(
  pool: Pool,
  request: express.Request,
  response: express.Response,
): Promise<IdentityUser | undefined> {
  const user = await activeSession(pool, request);
  if (!user) {
    response.status(401).json({ error: "Inicia sesión para continuar." });
    return;
  }
  if (user.account_type !== "user") {
    response.status(403).json({ error: "Esta sección requiere una cuenta de dealer." });
    return;
  }
  return user;
}

export class TasksController {
  constructor(private readonly pool: Pool) {}

  async list(request: express.Request, response: express.Response): Promise<void> {
    try {
      const user = await dealerUser(this.pool, request, response);
      if (!user) return;
      const dealerId = typeof request.query.dealerId === "string" ? request.query.dealerId : "";
      if (!UUID.test(dealerId) || !(await isTenantMember(this.pool, user.id, dealerId))) {
        response.status(403).json({ error: "No tienes acceso a este dealer." });
        return;
      }
      const advisorId = (await isTenantAdvisor(this.pool, user.id, dealerId)) ? user.id : null;
      const status = typeof request.query.status === "string" ? request.query.status : "all";
      if (!["all", "open", "in_progress", "completed", "cancelled"].includes(status)) {
        response.status(400).json({ error: "El filtro de tareas no es válido." });
        return;
      }
      const contactId = request.query.contactId === undefined ? null : request.query.contactId;
      const opportunityId =
        request.query.opportunityId === undefined ? null : request.query.opportunityId;
      if (
        [contactId, opportunityId].some(
          (value) => value !== null && (typeof value !== "string" || !UUID.test(value)),
        )
      ) {
        response.status(400).json({ error: "El filtro de contacto u oportunidad no es válido." });
        return;
      }
      const tasks = await withTenant(
        this.pool,
        dealerId,
        async (client) =>
          (
            await client.query(
              `SELECT ${TASK_COLUMNS} FROM public.crm_tasks t
          LEFT JOIN public.contacts c ON c.tenant_id=t.tenant_id AND c.id=t.contact_id
          LEFT JOIN public.app_users u ON u.id=t.assigned_user_id
         WHERE t.tenant_id=$1::uuid AND ($2='all' OR t.status=$2) AND ($3::uuid IS NULL OR t.assigned_user_id=$3::uuid)
           AND ($4::uuid IS NULL OR t.contact_id=$4::uuid)
           AND ($5::uuid IS NULL OR (t.source_entity_type='opportunity' AND t.source_entity_id=$5::uuid))
         ORDER BY CASE WHEN t.status IN ('open','in_progress') AND t.due_at < now() THEN 0 WHEN t.status IN ('open','in_progress') THEN 1 ELSE 2 END,
                  t.due_at NULLS LAST,t.created_at DESC LIMIT 250`,
              [dealerId, status, advisorId, contactId, opportunityId],
            )
          ).rows,
      );
      response.json({ tasks });
    } catch {
      if (!response.headersSent)
        response.status(500).json({ error: "No pudimos cargar las tareas." });
    }
  }

  async updateStatus(request: express.Request, response: express.Response): Promise<void> {
    try {
      const user = await dealerUser(this.pool, request, response);
      if (!user) return;
      const dealerId = typeof request.query.dealerId === "string" ? request.query.dealerId : "";
      const taskId = typeof request.params.taskId === "string" ? request.params.taskId : "";
      const status = (request.body as { status?: unknown } | undefined)?.status;
      if (
        !UUID.test(dealerId) ||
        !UUID.test(taskId) ||
        !(await isTenantMember(this.pool, user.id, dealerId))
      ) {
        response.status(403).json({ error: "No tienes acceso a esta tarea." });
        return;
      }
      const advisorId = (await isTenantAdvisor(this.pool, user.id, dealerId)) ? user.id : null;
      if (!["open", "in_progress", "completed", "cancelled"].includes(status as string)) {
        response.status(400).json({ error: "Selecciona un estado de tarea válido." });
        return;
      }
      const saved = await withTenant(this.pool, dealerId, async (client) => {
        const updated = await client.query(
          `UPDATE public.crm_tasks SET status=$3,updated_at=now(),completed_at=CASE WHEN $3='completed' THEN COALESCE(completed_at,now()) ELSE NULL END
            WHERE tenant_id=$1::uuid AND id=$2::uuid AND ($4::uuid IS NULL OR assigned_user_id=$4::uuid) RETURNING id::text AS id`,
          [dealerId, taskId, status, advisorId],
        );
        if (!updated.rowCount) return undefined;
        const task = (
          await client.query(
            `SELECT ${TASK_COLUMNS} FROM public.crm_tasks t LEFT JOIN public.contacts c ON c.tenant_id=t.tenant_id AND c.id=t.contact_id LEFT JOIN public.app_users u ON u.id=t.assigned_user_id WHERE t.tenant_id=$1::uuid AND t.id=$2::uuid`,
            [dealerId, taskId],
          )
        ).rows[0];
        const tenant = await client.query<{ dealer_name: string }>(
          "SELECT dealer_name FROM public.tenants WHERE dealer_id=$1::uuid",
          [dealerId],
        );
        await appendAudit(client, {
          actor: user,
          dealerId,
          dealerName: tenant.rows[0]?.dealer_name,
          category: "tasks",
          action: "task.status_updated",
          summary: `La tarea ${task.title} cambió a ${status}.`,
          referenceId: auditReference(request),
          entityId: taskId,
        });
        return task;
      });
      if (!saved) {
        response.status(404).json({ error: "No encontramos esa tarea." });
        return;
      }
      response.json({ task: saved });
    } catch {
      if (!response.headersSent)
        response.status(500).json({ error: "No pudimos actualizar la tarea." });
    }
  }
}

export function createTasksRouter(pool: Pool): express.Router {
  const router = express.Router();
  const controller = new TasksController(pool);
  router.get("/tasks", controller.list.bind(controller));
  router.patch("/tasks/:taskId", controller.updateStatus.bind(controller));
  return router;
}
