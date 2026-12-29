import type { Request, Response, NextFunction } from "express";
import type { Pool } from "pg";
import { UUID, dealerUser, isMember, withTenant } from "../contacts.route-helpers";
import { isTenantAdvisor } from "@/features/identity/application/tenant-membership.service";
import { validateMediaFile, MediaValidationError } from "@/modules/media/domain/conversation-media";
import {
  ConversationMediaRepository,
  MediaConflictError,
} from "@/modules/media/infrastructure/persistence/conversation-media.repository";

export class ConversationMediaUploadController {
  private readonly authorized = new WeakMap<
    Request,
    { tenantId: string; conversationId: string; userId: string }
  >();

  constructor(private readonly pool: Pool) {}

  authorize = async (request: Request, response: Response, next: NextFunction): Promise<void> => {
    try {
      const user = await dealerUser(this.pool, request, response);
      if (!user) return;
      const tenantId = String(request.query.dealerId ?? ""),
        conversationId = String(request.params.conversationId ?? "");
      if (!UUID.test(tenantId) || !UUID.test(conversationId)) {
        response.status(400).json({ error: "La conversación no es válida." });
        return;
      }
      if (!(await isMember(this.pool, user.id, tenantId))) {
        response.status(403).json({ error: "No tienes acceso a este dealer." });
        return;
      }
      const advisor = (await isTenantAdvisor(this.pool, user.id, tenantId)) ? user.id : null;
      const cv = await withTenant(
        this.pool,
        tenantId,
        async (client) =>
          (
            await client.query(
              "SELECT state FROM public.conversations WHERE tenant_id=$1 AND id=$2 AND ($3::uuid IS NULL OR assigned_user_id=$3)",
              [tenantId, conversationId, advisor],
            )
          ).rows[0],
      );
      if (!cv) {
        response.status(404).json({ error: "No encontramos esa conversación." });
        return;
      }
      if (cv.state !== "open") {
        response.status(409).json({ error: "Abre la conversación antes de enviar un adjunto." });
        return;
      }
      this.authorized.set(request, { tenantId, conversationId, userId: user.id });
      next();
    } catch {
      response.status(500).json({ error: "No pudimos autorizar la carga." });
    }
  };

  upload = async (request: Request, response: Response): Promise<void> => {
    try {
      const auth = this.authorized.get(request);
      if (!auth) {
        response.status(403).json({ error: "Carga no autorizada." });
        return;
      }
      const id = String(request.query.uploadId ?? "");
      if (!UUID.test(id) || !Buffer.isBuffer(request.body)) {
        response.status(400).json({ error: "La carga no es válida." });
        return;
      }
      const file = validateMediaFile(
        request.body,
        request.get("x-media-type") ?? "",
        String(request.query.filename ?? "adjunto"),
      );
      const result = await new ConversationMediaRepository(this.pool).upload(
        auth.tenantId,
        auth.conversationId,
        auth.userId,
        id,
        file,
      );
      response.status(201).json({ attachment: result });
    } catch (error) {
      response
        .status(
          error instanceof MediaValidationError
            ? 422
            : error instanceof MediaConflictError
              ? 409
              : 500,
        )
        .json({
          error:
            error instanceof MediaValidationError || error instanceof MediaConflictError
              ? error.message
              : "No pudimos conservar el archivo.",
        });
    }
  };

  bodyError = (
    error: unknown,
    _request: Request,
    response: Response,
    _next: NextFunction,
  ): void => {
    response
      .status((error as { type?: string }).type === "entity.too.large" ? 413 : 400)
      .json({ error: "El archivo excede el límite de carga o está incompleto." });
  };
}
