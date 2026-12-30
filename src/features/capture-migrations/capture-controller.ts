import type { Pool } from "pg";
import type { Request, Response, RequestHandler } from "express";
import { activeSession } from "@/features/identity/presentation/http/routes/route-helpers";
import { isTenantManager } from "@/features/identity/application/tenant-membership.service";
import { withTenant } from "@/features/identity/infrastructure/persistence/postgres/tenant-transaction";
import { CaptureError, object } from "./capture-domain";
import { CaptureRepository } from "./capture-repository";
import { captureQa } from "./capture-qa";

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

export class CaptureController {
  private readonly repository: CaptureRepository;
  constructor(private readonly pool: Pool) {
    this.repository = new CaptureRepository(pool);
  }

  access: RequestHandler = async (req, res, next) => {
    try {
      res.set("Cache-Control", "no-store");
      const user = await activeSession(this.pool, req);
      if (!user) throw new CaptureError("Inicia sesión para continuar.", 401);
      const tenant = typeof req.query.dealerId === "string" ? req.query.dealerId : "";
      if (!uuid.test(tenant) || Object.keys(req.query).some((key) => key !== "dealerId"))
        throw new CaptureError("Indica un dealer válido.");
      const admin = user.account_type === "admin";
      if (!admin && (!(await isTenantManager(this.pool, user.id, tenant)) || req.method !== "GET"))
        throw new CaptureError(
          "El administrador global opera la migración y el gestor consulta su dealer.",
          403,
        );
      if (req.method !== "GET" && process.env.NODE_ENV !== "development")
        throw new CaptureError("Las operaciones APX-G09 están limitadas al ensayo local QA.", 403);
      const active = await withTenant(
        this.pool,
        tenant,
        async (client) =>
          (
            await client.query(
              "SELECT 1 FROM public.tenants WHERE dealer_id=$1 AND status='active'",
              [tenant],
            )
          ).rowCount,
      );
      if (!active) throw new CaptureError("No encontramos el dealer activo.", 404);
      res.locals.tenant = tenant;
      res.locals.actor = user.id;
      res.locals.canManage = admin && process.env.NODE_ENV === "development";
      next();
    } catch (error) {
      this.error(res, error);
    }
  };

  list = this.handle(async (_req, res) => {
    res.json({
      items: await this.repository.list(res.locals.tenant),
      canManage: res.locals.canManage,
    });
  });
  demo = this.handle(async (_req, res) => {
    res.json({ bundle: captureQa(res.locals.tenant) });
  });
  details = this.handle(async (req, res) => {
    res.json(await this.repository.details(res.locals.tenant, this.id(req)));
  });
  preview = this.handle(async (req, res) => {
    const body = object(req.body, ["bundle"]);
    res.json(await this.repository.preview(res.locals.tenant, body.bundle));
  });
  register = this.handle(async (req, res) => {
    const body = object(req.body, ["bundle", "checksum", "confirm"]);
    this.confirm(body);
    if (typeof body.checksum !== "string" || !/^[a-f0-9]{64}$/.test(body.checksum))
      throw new CaptureError("Valida la vista previa antes de registrar el inventario.");
    res.json(
      await this.repository.register(
        res.locals.tenant,
        res.locals.actor,
        body.bundle,
        body.checksum,
      ),
    );
  });
  rehearse = this.handle(async (req, res) => {
    const body = object(req.body, ["capture", "expectedVersion", "confirm"]);
    this.confirm(body);
    this.version(body);
    res.json(
      await this.repository.rehearse(
        res.locals.tenant,
        res.locals.actor,
        this.id(req),
        body.capture,
        body.expectedVersion,
      ),
    );
  });
  prepare = this.select("prepare");
  restore = this.select("return");

  private select(action: "prepare" | "return") {
    return this.handle(async (req, res) => {
      const body = object(req.body, ["expectedVersion", "note", "confirm"]);
      this.confirm(body);
      this.version(body);
      res.json(
        await this.repository.select(
          res.locals.tenant,
          res.locals.actor,
          this.id(req),
          action,
          body.expectedVersion,
          body.note,
        ),
      );
    });
  }
  private confirm(body: Record<string, any>) {
    if (body.confirm !== true) throw new CaptureError("Confirma expresamente la operación QA.");
  }
  private version(body: Record<string, any>) {
    if (!Number.isSafeInteger(body.expectedVersion) || body.expectedVersion < 0)
      throw new CaptureError("Actualiza la versión de selección.");
  }
  private id(req: Request) {
    const id = String(req.params.id);
    if (!uuid.test(id)) throw new CaptureError("Indica un inventario válido.");
    return id;
  }
  private handle(action: (req: Request, res: Response) => Promise<void>): RequestHandler {
    return async (req, res) => {
      try {
        await action(req, res);
      } catch (error) {
        this.error(res, error);
      }
    };
  }
  private error(res: Response, error: unknown) {
    res.status(error instanceof CaptureError ? error.status : 503).json({
      error:
        error instanceof CaptureError
          ? error.message
          : "No pudimos completar el ensayo. Conservamos los datos anteriores.",
    });
  }
}
