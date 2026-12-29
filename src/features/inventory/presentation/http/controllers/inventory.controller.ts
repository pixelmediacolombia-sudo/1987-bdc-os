import type { Request, Response } from "express";
import type { Pool } from "pg";
import {
  dealerUser,
  isMember,
  UUID,
} from "@/features/contacts/presentation/http/contacts.route-helpers";
import {
  listAvailableInventory,
  listInventorySourceHealth,
  revalidateInventoryOffer,
  type InventoryOfferProof,
} from "@/features/inventory/application/inventory-availability.service";
import { parseInventoryOfferProof } from "@/features/inventory/domain/inventory-availability";
import { importInventoryFeed } from "@/features/inventory/application/import-inventory-feed";
import { isTenantManager } from "@/features/identity/application/tenant-membership.service";

export class InventoryController {
  constructor(private readonly pool: Pool) {}

  async available(request: Request, response: Response): Promise<void> {
    try {
      const user = await dealerUser(this.pool, request, response);
      if (!user) return;
      const dealerId = typeof request.query.dealerId === "string" ? request.query.dealerId : "";
      if (!UUID.test(dealerId)) {
        response.status(400).json({ error: "Selecciona un dealer válido." });
        return;
      }
      if (!(await isMember(this.pool, user.id, dealerId))) {
        response.status(403).json({ error: "No tienes acceso a este dealer." });
        return;
      }
      const [items, sources] = await Promise.all([
        listAvailableInventory(this.pool, dealerId),
        listInventorySourceHealth(this.pool, dealerId),
      ]);
      response.json({ items, sources, confirmationLimitMinutes: 30 });
    } catch {
      if (!response.headersSent)
        response.status(500).json({ error: "No pudimos consultar el inventario." });
    }
  }

  async revalidate(request: Request, response: Response): Promise<void> {
    try {
      const user = await dealerUser(this.pool, request, response);
      if (!user) return;
      const dealerId = typeof request.query.dealerId === "string" ? request.query.dealerId : "";
      const proof: InventoryOfferProof | undefined = parseInventoryOfferProof(request.body);
      if (!UUID.test(dealerId) || !proof) {
        response.status(400).json({ error: "Selecciona una unidad válida." });
        return;
      }
      if (!(await isMember(this.pool, user.id, dealerId))) {
        response.status(403).json({ error: "No tienes acceso a este dealer." });
        return;
      }
      response.json({ check: await revalidateInventoryOffer(this.pool, dealerId, proof) });
    } catch {
      if (!response.headersSent)
        response.status(500).json({ error: "No pudimos revalidar la unidad." });
    }
  }

  async importFile(request: Request, response: Response): Promise<void> {
    try {
      const user = await dealerUser(this.pool, request, response);
      if (!user) return;
      const dealerId = typeof request.query.dealerId === "string" ? request.query.dealerId : "";
      const body =
        request.body && typeof request.body === "object" && !Array.isArray(request.body)
          ? (request.body as Record<string, unknown>)
          : undefined;
      if (
        !UUID.test(dealerId) ||
        body?.dealerId !== dealerId ||
        !Array.isArray(body.units) ||
        body.units.length > 500 ||
        body.sourceStatus === "interrupted"
      ) {
        response
          .status(400)
          .json({ error: "El archivo debe corresponder al dealer y contener hasta 500 unidades." });
        return;
      }
      if (!(await isTenantManager(this.pool, user.id, dealerId))) {
        response
          .status(403)
          .json({ error: "Sólo el gestor de este dealer puede importar inventario." });
        return;
      }
      response.json({ result: await importInventoryFeed(this.pool, body, user.id) });
    } catch (error) {
      if (!response.headersSent)
        response
          .status(error instanceof Error && error.message === "invalid_feed" ? 400 : 500)
          .json({ error: "No pudimos importar el archivo de inventario." });
    }
  }

  async interruptSource(request: Request, response: Response): Promise<void> {
    try {
      const user = await dealerUser(this.pool, request, response);
      if (!user) return;
      const dealerId = typeof request.query.dealerId === "string" ? request.query.dealerId : "";
      const sourceId = typeof request.params.sourceId === "string" ? request.params.sourceId : "";
      if (!UUID.test(dealerId) || !/^[a-zA-Z0-9_.:-]{1,100}$/.test(sourceId)) {
        response.status(400).json({ error: "Selecciona una fuente válida." });
        return;
      }
      if (!(await isTenantManager(this.pool, user.id, dealerId))) {
        response
          .status(403)
          .json({ error: "Sólo el gestor de este dealer puede interrumpir una fuente." });
        return;
      }
      response.json({
        result: await importInventoryFeed(
          this.pool,
          { dealerId, sourceId, sourceStatus: "interrupted", units: [] },
          user.id,
        ),
      });
    } catch {
      if (!response.headersSent)
        response.status(500).json({ error: "No pudimos interrumpir la fuente." });
    }
  }
}
