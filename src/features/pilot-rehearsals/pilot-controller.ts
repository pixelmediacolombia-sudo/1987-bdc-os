import type { Pool } from "pg";
import type { Request, Response, RequestHandler } from "express";
import { activeSession } from "@/features/identity/presentation/http/routes/route-helpers";
import { isTenantManager } from "@/features/identity/application/tenant-membership.service";
import { withTenant } from "@/features/identity/infrastructure/persistence/postgres/tenant-transaction";
import { PilotError, pilotInput } from "./pilot-domain";
import { PilotRepository } from "./pilot-repository";

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

export class PilotController {
  private readonly repository: PilotRepository;
  constructor(private readonly pool: Pool) {
    this.repository = new PilotRepository(pool);
  }

  access: RequestHandler = async (req, res, next) => {
    try {
      res.set("Cache-Control", "no-store");
      const user = await activeSession(this.pool, req);
      if (!user) throw new PilotError("Inicia sesión para continuar.", 401);
      const tenant = typeof req.query.dealerId === "string" ? req.query.dealerId : "";
      if (!uuid.test(tenant) || Object.keys(req.query).some((key) => key !== "dealerId"))
        throw new PilotError("Indica un dealer válido.");
      const admin = user.account_type === "admin";
      if (!admin && (!(await isTenantManager(this.pool, user.id, tenant)) || req.method !== "GET"))
        throw new PilotError(
          "El administrador global opera el piloto QA; el gestor consulta su dealer.",
          403,
        );
      if (req.method !== "GET" && process.env.NODE_ENV !== "development")
        throw new PilotError("APX-P01 solo admite ensayos QA locales.", 403);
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
      if (!active) throw new PilotError("No encontramos el dealer activo.", 404);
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
  details = this.handle(async (req, res) => {
    res.json(await this.repository.details(res.locals.tenant, this.id(req)));
  });
  prepare = this.handle(async (req, res) => {
    const body = pilotInput(req.body, ["caseKey", "title", "confirm"]);
    if (body.confirm !== true)
      throw new PilotError("Confirma expresamente la preparación del caso QA.");
    res.json(
      await this.repository.prepare(res.locals.tenant, res.locals.actor, body.caseKey, body.title),
    );
  });
  verify = this.record("verify");
  restore = this.record("return");

  private record(action: "verify" | "return") {
    return this.handle(async (req, res) => {
      const body = pilotInput(req.body, [
        "expectedVersion",
        "expectedFingerprint",
        "note",
        "confirm",
      ]);
      if (
        body.confirm !== true ||
        !Number.isSafeInteger(body.expectedVersion) ||
        body.expectedVersion < 1 ||
        typeof body.expectedFingerprint !== "string" ||
        !/^[a-f0-9]{64}$/.test(body.expectedFingerprint)
      )
        throw new PilotError("Confirma el ensayo, su versión y la evidencia consultada.");
      res.json(
        await this.repository.record(
          res.locals.tenant,
          res.locals.actor,
          this.id(req),
          action,
          body.expectedVersion,
          body.expectedFingerprint,
          body.note,
        ),
      );
    });
  }
  private id(req: Request) {
    const id = String(req.params.id);
    if (!uuid.test(id)) throw new PilotError("Indica un ensayo válido.");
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
    res.status(error instanceof PilotError ? error.status : 503).json({
      error:
        error instanceof PilotError
          ? error.message
          : "No pudimos completar el ensayo. Se conservan los datos anteriores.",
    });
  }
}
