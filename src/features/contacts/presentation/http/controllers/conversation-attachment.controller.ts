import type { Request, Response } from "express";
import type { Pool } from "pg";
import type { ConversationAttachmentReader } from "@/features/contacts/application/conversation-attachment-reader.port";
import { UUID, dealerUser, withTenant, isMember } from "../contacts.route-helpers";
import { isTenantAdvisor } from "@/features/identity/application/tenant-membership.service";

export class ConversationAttachmentController {
  constructor(
    private readonly pool: Pool,
    private readonly reader?: ConversationAttachmentReader,
  ) {}

  download = async (request: Request, response: Response): Promise<void> => {
    try {
      const user = await dealerUser(this.pool, request, response);
      if (!user) return;
      const dealerId = typeof request.query.dealerId === "string" ? request.query.dealerId : "";
      const contactId = String(request.params.contactId ?? "");
      const messageId = String(request.params.messageId ?? "");
      const index = String(request.params.index ?? "");
      if (
        ![dealerId, contactId, messageId].every((value) => UUID.test(value)) ||
        !/^[0-9]$/.test(index)
      ) {
        response.status(400).json({ error: "El adjunto no es válido." });
        return;
      }
      if (!(await isMember(this.pool, user.id, dealerId))) {
        response.status(403).json({ error: "No tienes acceso a este dealer." });
        return;
      }
      const advisorId = (await isTenantAdvisor(this.pool, user.id, dealerId)) ? user.id : null;
      const row = await withTenant(
        this.pool,
        dealerId,
        async (client) =>
          (
            await client.query(
              `SELECT m.provider_account_id AS account,m.provider_attachments->$4::int AS attachment
        FROM public.messages m JOIN public.conversations cv ON cv.id=m.conversation_id AND cv.tenant_id=m.tenant_id
        WHERE m.tenant_id=$1::uuid AND cv.contact_id=$2::uuid AND m.id=$3::uuid AND ($5::uuid IS NULL OR cv.assigned_user_id=$5::uuid)`,
              [dealerId, contactId, messageId, Number(index), advisorId],
            )
          ).rows[0],
      );
      if (!row?.attachment || !["image", "audio"].includes(row.attachment.kind)) {
        response.status(404).json({ error: "No encontramos ese adjunto." });
        return;
      }
      if (!this.reader) {
        response.status(503).json({ error: "La consulta de adjuntos no está disponible." });
        return;
      }
      const bytes = await this.reader.read(dealerId, row.account, row.attachment, {
        messageId,
        index: Number(index),
      });
      const filename =
        typeof row.attachment.filename === "string"
          ? row.attachment.filename.slice(0, 160)
          : `adjunto-${index}`;
      response.setHeader("Cache-Control", "private, no-store");
      response.setHeader("X-Content-Type-Options", "nosniff");
      response.setHeader(
        "Content-Disposition",
        `attachment; filename="attachment"; filename*=UTF-8''${encodeURIComponent(filename).replaceAll("'", "%27")}`,
      );
      response.type("application/octet-stream").status(200).send(bytes);
    } catch {
      if (!response.headersSent)
        response.status(502).json({
          error:
            "No pudimos obtener el adjunto. Puede haber caducado o requerir reconectar el canal.",
        });
    }
  };
}
