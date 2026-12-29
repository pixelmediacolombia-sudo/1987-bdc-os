import type { Request, Response } from "express";
import type { Pool } from "pg";
import {
  dealerUser,
  isMember,
  UUID,
} from "@/features/contacts/presentation/http/contacts.route-helpers";
import {
  isTenantAdvisor,
  isTenantManager,
} from "@/features/identity/application/tenant-membership.service";
import { SofiaAssistanceRepository } from "@/modules/conversation-agents/infrastructure/persistence/postgres/sofia-assistance.repository";
import { AssistanceConflict } from "@/modules/conversation-agents/domain/sofia-assistance";
import {
  listAvailableInventory,
  listInventorySourceHealth,
} from "@/features/inventory/application/inventory-availability.service";

export class SofiaAssistanceController {
  private readonly repository: SofiaAssistanceRepository;

  constructor(private readonly pool: Pool) {
    this.repository = new SofiaAssistanceRepository(pool);
  }

  private async access(request: Request, response: Response) {
    const user = await dealerUser(this.pool, request, response);
    if (!user) return;
    const tenantId = typeof request.query.dealerId === "string" ? request.query.dealerId : "";
    const conversationId =
      typeof request.params.conversationId === "string" ? request.params.conversationId : "";
    if (!UUID.test(tenantId) || !UUID.test(conversationId)) {
      response.status(400).json({ error: "La conversación o el dealer no es válido." });
      return;
    }
    if (!(await isMember(this.pool, user.id, tenantId))) {
      response.status(403).json({ error: "No tienes acceso a este dealer." });
      return;
    }
    const manager = await isTenantManager(this.pool, user.id, tenantId),
      advisor = await isTenantAdvisor(this.pool, user.id, tenantId);
    if (!manager && !advisor) {
      response.status(403).json({ error: "La atención requiere un gestor o asesor." });
      return;
    }
    return { tenantId, conversationId, userId: user.id, advisorId: manager ? null : user.id };
  }

  get = async (request: Request, response: Response) => {
    try {
      const access = await this.access(request, response);
      if (!access) return;
      const context = await this.repository.load(
        access.tenantId,
        access.conversationId,
        access.advisorId,
      );
      if (!context) {
        response.status(404).json({ error: "No encontramos esa conversación." });
        return;
      }
      const [units, sources] = await Promise.all([
        listAvailableInventory(this.pool, access.tenantId),
        listInventorySourceHealth(this.pool, access.tenantId),
      ]);
      response.setHeader("Cache-Control", "no-store");
      response.json({
        context: {
          ...context,
          inventory: { availableCount: units.length, sources },
          checkedAt: new Date().toISOString(),
        },
      });
    } catch {
      if (!response.headersSent)
        response.status(503).json({ error: "No pudimos consultar el contexto de SofIA." });
    }
  };

  update = async (request: Request, response: Response) => {
    try {
      const access = await this.access(request, response);
      if (!access) return;
      const body = request.body;
      if (
        !body ||
        !["human", "assisted"].includes(body.mode) ||
        !Number.isInteger(body.revision) ||
        body.revision < 0 ||
        body.confirm !== true ||
        Object.keys(body).some((key) => !["mode", "revision", "confirm"].includes(key))
      ) {
        response
          .status(400)
          .json({ error: "Confirma el cambio de atención con la revisión vigente." });
        return;
      }
      const saved = await this.repository.setMode(
        access.tenantId,
        access.conversationId,
        access.userId,
        access.advisorId,
        body.mode,
        body.revision,
      );
      if (!saved) {
        response.status(404).json({ error: "No encontramos esa conversación." });
        return;
      }
      await this.get(request, response);
    } catch (error) {
      if (!response.headersSent)
        response.status(error instanceof AssistanceConflict ? 409 : 503).json({
          error:
            error instanceof AssistanceConflict
              ? error.message
              : "No pudimos cambiar el control de atención.",
        });
    }
  };
}
