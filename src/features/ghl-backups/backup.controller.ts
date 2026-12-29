import type { Request, RequestHandler, Response } from "express";
import type { Pool } from "pg";
import { BackupError } from "./backup-contract";
import { GhlBackupRepository } from "./backup.repository";
import { GhlImportRepository } from "./import.repository";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class GhlBackupController {
  private readonly backups: GhlBackupRepository;
  private readonly imports: GhlImportRepository;

  constructor(pool: Pool) {
    this.backups = new GhlBackupRepository(pool);
    this.imports = new GhlImportRepository(pool);
  }

  readonly listBackups = this.handle(async (_request, response) => {
    response.json({
      backups: await this.backups.list(response.locals.dealerId),
      canManage: response.locals.canManage,
      mode: "local_qa",
      realGhlInventory: "pending",
    });
  });

  readonly saveBackup = this.handle(async (request, response) => {
    const result = await this.backups.save(
      response.locals.dealerId,
      response.locals.actorId,
      request.body,
    );
    response.status(result.reused ? 200 : 201).json(result);
  });

  readonly downloadBackup = this.handle(async (request, response) => {
    const id = this.resourceId(request, "respaldo");
    const bundle = await this.backups.bundle(response.locals.dealerId, id);
    response
      .set("Content-Disposition", `attachment; filename="hgs-ghl-qa-${id}.json"`)
      .json(bundle);
  });

  readonly checkRestore = this.handle(async (request, response) => {
    const id = this.resourceId(request, "respaldo");
    if (
      request.body?.confirm !== true ||
      Object.keys(request.body).some((key) => key !== "confirm")
    ) {
      throw new BackupError("Confirma el ensayo de restauración aislada.");
    }
    response.json(await this.backups.restoreCheck(response.locals.dealerId, id));
  });

  readonly listImports = this.handle(async (_request, response) => {
    response.json({ batches: await this.imports.list(response.locals.dealerId) });
  });

  readonly getImport = this.handle(async (request, response) => {
    const id = this.resourceId(request, "lote");
    response.json(await this.imports.details(response.locals.dealerId, id));
  });

  readonly previewImport = this.handle(async (request, response) => {
    const id = this.resourceId(request, "respaldo");
    response.json(await this.imports.preview(response.locals.dealerId, id));
  });

  readonly executeImport = this.handle(async (request, response) => {
    const id = this.resourceId(request, "respaldo");
    if (
      request.body?.confirm !== true ||
      typeof request.body.checksum !== "string" ||
      !/^[a-f0-9]{64}$/.test(request.body.checksum) ||
      Object.keys(request.body).some((key) => !["confirm", "checksum"].includes(key))
    ) {
      throw new BackupError("Confirma el lote y la integridad de su vista previa.");
    }
    response.json(
      await this.imports.execute(
        response.locals.dealerId,
        response.locals.actorId,
        id,
        request.body.checksum,
      ),
    );
  });

  readonly rollbackImport = this.handle(async (request, response) => {
    const id = this.resourceId(request, "lote");
    if (
      request.body?.confirm !== true ||
      Object.keys(request.body).some((key) => key !== "confirm")
    ) {
      throw new BackupError("Confirma la reversión de este lote.");
    }
    response.json(
      await this.imports.rollback(response.locals.dealerId, response.locals.actorId, id),
    );
  });

  private resourceId(request: Request, resource: "respaldo" | "lote"): string {
    const id = String(request.params.id);
    if (!UUID.test(id)) throw new BackupError(`Indica un ${resource} válido.`);
    return id;
  }

  private handle(action: (request: Request, response: Response) => Promise<void>): RequestHandler {
    return async (request, response) => {
      try {
        await action(request, response);
      } catch (error) {
        response.status(error instanceof BackupError ? error.status : 500).json({
          error:
            error instanceof BackupError
              ? error.message
              : "No pudimos procesar el respaldo. Reintenta sin modificar el archivo original.",
        });
      }
    };
  }
}
