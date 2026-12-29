import type { Request, Response, RequestHandler } from "express";
import type { Pool } from "pg";
import { activeSession } from "@/features/identity/presentation/http/routes/route-helpers";
import { isTenantManager } from "@/features/identity/application/tenant-membership.service";
import { withTenant } from "@/features/identity/infrastructure/persistence/postgres/tenant-transaction";
import { WorkflowMigrationRepository } from "./workflow-migration.repository";
import { WorkflowMigrationError } from "./workflow-migration.domain";

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

export class WorkflowMigrationController {
  private readonly repository: WorkflowMigrationRepository;

  constructor(private readonly pool: Pool) {
    this.repository = new WorkflowMigrationRepository(pool);
  }

  access: RequestHandler = async (req, res, next) => {
    try {
      res.set("Cache-Control", "no-store");
      const user = await activeSession(this.pool, req);
      if (!user) {
        res.status(401).json({ error: "Inicia sesión para continuar." });
        return;
      }
      const tenant = typeof req.query.dealerId === "string" ? req.query.dealerId : "";
      if (!uuid.test(tenant) || Object.keys(req.query).some((k) => k !== "dealerId"))
        throw new WorkflowMigrationError("Indica un dealer válido.");
      const admin = user.account_type === "admin";
      if (!admin && (!(await isTenantManager(this.pool, user.id, tenant)) || req.method !== "GET"))
        throw new WorkflowMigrationError(
          "El administrador global opera la migración. El gestor tiene acceso de consulta.",
          403,
        );
      if (
        !(await withTenant(
          this.pool,
          tenant,
          async (c) =>
            (
              await c.query("SELECT 1 FROM public.tenants WHERE dealer_id=$1 AND status='active'", [
                tenant,
              ])
            ).rowCount,
        ))
      )
        throw new WorkflowMigrationError("No encontramos el dealer activo.", 404);
      res.locals.tenant = tenant;
      res.locals.actor = user.id;
      res.locals.canManage = admin;
      next();
    } catch (e) {
      this.error(res, e);
    }
  };

  list = this.handle(async (_req, res) => {
    res.json({
      items: await this.repository.list(res.locals.tenant),
      canManage: res.locals.canManage,
      mode: "local_qa",
      realInventory: "pending",
    });
  });

  details = this.handle(async (req, res) => {
    res.json(await this.repository.details(res.locals.tenant, this.id(req)));
  });

  capture = this.handle(async (req, res) => {
    if (
      req.body?.confirm !== true ||
      Object.keys(req.body).some((k) => !["confirm", "bundle"].includes(k))
    )
      throw new WorkflowMigrationError("Confirma el inventario QA.");
    res.json(await this.repository.capture(res.locals.tenant, res.locals.actor, req.body.bundle));
  });

  demo = this.handle(async (req, res) => {
    if (req.body?.confirm !== true || Object.keys(req.body).some((k) => k !== "confirm"))
      throw new WorkflowMigrationError("Confirma la preparación QA.");
    res.json(await this.repository.demo(res.locals.tenant, res.locals.actor));
  });

  rebuild = this.command("rebuild");
  validate = this.command("validate");
  activate = this.command("activate");
  pause = this.command("pause");
  rollback = this.command("rollback");

  private command(action: Parameters<WorkflowMigrationRepository["command"]>[3]) {
    return this.handle(async (req, res) => {
      res.json(
        await this.repository.command(
          res.locals.tenant,
          res.locals.actor,
          this.id(req),
          action,
          req.body,
        ),
      );
    });
  }

  private id(req: Request) {
    const id = typeof req.params.id === "string" ? req.params.id : "";
    if (!uuid.test(id)) throw new WorkflowMigrationError("El origen no es válido.");
    return id;
  }

  private handle(fn: (req: Request, res: Response) => Promise<void>): RequestHandler {
    return async (req, res) => {
      try {
        await fn(req, res);
      } catch (e) {
        this.error(res, e);
      }
    };
  }

  private error(res: Response, e: unknown) {
    if (!res.headersSent)
      res.status(e instanceof WorkflowMigrationError ? e.status : 503).json({
        error:
          e instanceof WorkflowMigrationError
            ? e.message
            : "No pudimos procesar la migración de workflows.",
      });
  }
}
