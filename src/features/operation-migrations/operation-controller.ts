import type { Pool } from "pg";
import type { Request, Response, RequestHandler } from "express";
import { activeSession } from "@/features/identity/presentation/http/routes/route-helpers";
import { isTenantManager } from "@/features/identity/application/tenant-membership.service";
import { withTenant } from "@/features/identity/infrastructure/persistence/postgres/tenant-transaction";
import { OperationRepository } from "./operation-repository";
import { BackupError } from "./operation-contract";

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

export class OperationController {
  private readonly repository: OperationRepository;

  constructor(private readonly pool: Pool) {
    this.repository = new OperationRepository(pool);
  }

  access: RequestHandler = async (req, res, next) => {
    try {
      res.set("Cache-Control", "no-store");
      const user = await activeSession(this.pool, req);
      if (!user) throw new BackupError("Inicia sesión para continuar.", 401);
      const tenant = typeof req.query.dealerId === "string" ? req.query.dealerId : "";
      if (!uuid.test(tenant) || Object.keys(req.query).some((k) => k !== "dealerId"))
        throw new BackupError("Indica un dealer válido.");
      const admin = user.account_type === "admin";
      if (!admin && (!(await isTenantManager(this.pool, user.id, tenant)) || req.method !== "GET"))
        throw new BackupError(
          "Solo el administrador global opera la migración; el gestor consulta su dealer.",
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
        throw new BackupError("No encontramos el dealer activo.", 404);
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
    });
  });

  demo = this.handle(async (_req, res) => {
    res.json({ bundle: await this.repository.demo(res.locals.tenant) });
  });

  details = this.handle(async (req, res) => {
    res.json(await this.repository.details(res.locals.tenant, this.id(req)));
  });

  preview = this.handle(async (req, res) => {
    this.body(req, ["bundle"]);
    res.json(await this.repository.preview(res.locals.tenant, req.body.bundle));
  });

  execute = this.handle(async (req, res) => {
    this.body(req, ["bundle", "confirm", "checksum"]);
    this.confirm(req);
    res.json(
      await this.repository.execute(
        res.locals.tenant,
        res.locals.actor,
        req.body.bundle,
        req.body.checksum,
      ),
    );
  });

  rollback = this.handle(async (req, res) => {
    this.body(req, ["confirm", "checksum"]);
    this.confirm(req);
    res.json(
      await this.repository.rollback(
        res.locals.tenant,
        res.locals.actor,
        this.id(req),
        req.body.checksum,
      ),
    );
  });

  private body(req: Request, fields: string[]) {
    if (
      !req.body ||
      typeof req.body !== "object" ||
      Array.isArray(req.body) ||
      Object.keys(req.body).some((k) => !fields.includes(k))
    )
      throw new BackupError("Revisa los campos de la operación.");
  }

  private confirm(req: Request) {
    if (
      req.body.confirm !== true ||
      typeof req.body.checksum !== "string" ||
      !/^[a-f0-9]{64}$/.test(req.body.checksum)
    )
      throw new BackupError("Confirma el lote y la integridad de su vista previa.");
  }

  private id(req: Request) {
    const id = String(req.params.id);
    if (!uuid.test(id)) throw new BackupError("Indica un lote válido.");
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
    res.status(e instanceof BackupError ? e.status : 503).json({
      error:
        e instanceof BackupError
          ? e.message
          : "No pudimos completar la operación QA. Se conservan los registros anteriores.",
    });
  }
}
