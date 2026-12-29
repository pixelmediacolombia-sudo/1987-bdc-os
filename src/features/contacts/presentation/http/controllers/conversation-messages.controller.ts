import { isExplicitOptOut } from "@/modules/conversation-agents/domain/sofia-assistance";
import express, { type Request, type Response } from "express";
import type { Pool } from "pg";
import type {
  ConversationReplySender,
  ConversationReplyChannel,
} from "@/features/contacts/application/conversation-reply-sender.port";
import { MetaGraphApiError } from "@/features/meta/infrastructure/meta-graph-api.client";
import { UUID, dealerUser, withTenant, isMember, auditContact } from "../contacts.route-helpers";
import { isTenantAdvisor } from "@/features/identity/application/tenant-membership.service";
import { parseInventoryOfferProof } from "@/features/inventory/domain/inventory-availability";
import {
  revalidateInventoryOffer,
  revalidateInventoryOfferWithinTransaction,
} from "@/features/inventory/application/inventory-availability.service";

export class ConversationMessageController {
  constructor(
    private readonly pool: Pool,
    private readonly replySender?: ConversationReplySender,
  ) {}

  async createConversationsByConversationIdMessages(
    request: Request,
    response: Response,
  ): Promise<void> {
    try {
      const user = await dealerUser(this.pool, request, response);
      if (!user) return;
      const dealerId = typeof request.query.dealerId === "string" ? request.query.dealerId : "";
      const conversationId =
        typeof request.params.conversationId === "string" ? request.params.conversationId : "";
      const body =
        request.body && typeof request.body === "object" && !Array.isArray(request.body)
          ? (request.body as Record<string, unknown>)
          : undefined;
      const clientMessageId = typeof body?.clientMessageId === "string" ? body.clientMessageId : "";
      const attachmentId = typeof body?.attachmentId === "string" ? body.attachmentId : undefined;
      let content = typeof body?.content === "string" ? body.content.trim() : "";
      const inventoryProof =
        body?.inventoryProof === undefined
          ? undefined
          : parseInventoryOfferProof(body.inventoryProof);
      if (!UUID.test(dealerId) || !UUID.test(conversationId)) {
        response.status(400).json({ error: "El dealer o la conversación no es válida." });
        return;
      }
      if (
        !UUID.test(clientMessageId) ||
        (!content && !attachmentId) ||
        content.length > 2000 ||
        (attachmentId !== undefined &&
          (!UUID.test(attachmentId) || content.length > 0 || inventoryProof)) ||
        (body?.inventoryProof !== undefined && !inventoryProof) ||
        Object.keys(body ?? {}).some(
          (key) => !["clientMessageId", "content", "inventoryProof", "attachmentId"].includes(key),
        )
      ) {
        response
          .status(400)
          .json({ error: "Escribe una respuesta válida de hasta 2000 caracteres." });
        return;
      }
      if (!(await isMember(this.pool, user.id, dealerId))) {
        response.status(403).json({ error: "No tienes acceso a este dealer." });
        return;
      }
      const advisorId = (await isTenantAdvisor(this.pool, user.id, dealerId)) ? user.id : null;
      if (!this.replySender) {
        response
          .status(503)
          .json({ error: "El envío de mensajes no está disponible en este momento." });
        return;
      }

      const reservation = await withTenant(this.pool, dealerId, async (client) => {
        await client.query("SELECT set_config('app.user_id', $1, true)", [user.id]);
        const conversation = await client.query<{
          contactId: string;
          providerContactId: string;
          channel: string;
          state: string;
          consentState: string;
          latestInbound: string | null;
        }>(
          `SELECT cv.contact_id::text AS "contactId", c.provider_contact_id AS "providerContactId", cv.channel, cv.state, c.consent_state AS "consentState",
              (SELECT content FROM public.messages WHERE tenant_id=cv.tenant_id AND conversation_id=cv.id AND direction='inbound' ORDER BY created_at DESC,id DESC LIMIT 1) AS "latestInbound"
             FROM public.conversations AS cv JOIN public.contacts AS c ON c.id = cv.contact_id AND c.tenant_id = cv.tenant_id
            WHERE cv.id = $1::uuid AND cv.tenant_id = $2::uuid AND ($3::uuid IS NULL OR cv.assigned_user_id=$3::uuid) FOR UPDATE OF cv`,
          [conversationId, dealerId, advisorId],
        );
        const current = conversation.rows[0];
        if (!current) return { kind: "missing" as const };
        if (current.consentState === "denied" || isExplicitOptOut(current.latestInbound ?? ""))
          return { kind: "opt_out" as const };
        if (current.state !== "open") return { kind: "closed" as const };
        const media = attachmentId
          ? (
              await client.query(
                `SELECT id::text,kind,mime_type,filename,byte_length,data,message_id::text FROM public.conversation_media_files
          WHERE tenant_id=$1 AND conversation_id=$2 AND id=$3 AND uploaded_by=$4 AND origin='outbound' FOR UPDATE`,
                [dealerId, conversationId, attachmentId, user.id],
              )
            ).rows[0]
          : undefined;
        if (attachmentId && !media) return { kind: "media_missing" as const };
        if (media) content = `Adjunto: ${media.filename}`;
        const existing = await client.query<{
          id: string;
          content: string;
          status: string;
          createdAt: Date | string;
          externalId: string | null;
        }>(
          `SELECT id::text AS id, content, status, created_at AS "createdAt", external_id AS "externalId"
             FROM public.messages WHERE tenant_id = $1::uuid AND conversation_id = $2::uuid AND client_message_id = $3::uuid FOR UPDATE`,
          [dealerId, conversationId, clientMessageId],
        );
        let message = existing.rows[0];
        if (media?.message_id && media.message_id !== message?.id)
          return { kind: "key_conflict" as const };
        if (message) {
          const savedMedia = (
            await client.query(
              "SELECT provider_attachments->0->>'archiveId' AS id FROM public.messages WHERE tenant_id=$1 AND id=$2",
              [dealerId, message.id],
            )
          ).rows[0]?.id;
          if ((savedMedia ?? undefined) !== attachmentId) return { kind: "key_conflict" as const };
        }
        if (message && message.content !== content) return { kind: "key_conflict" as const };
        if (message?.status === "sent") return { kind: "sent" as const, message };
        if (message?.status === "pending") return { kind: "pending" as const, message };
        if (message?.status === "uncertain") return { kind: "uncertain" as const, message };
        if (inventoryProof) {
          const check = await revalidateInventoryOfferWithinTransaction(
            client,
            dealerId,
            inventoryProof,
          );
          if (!check.valid)
            return { kind: "inventory_invalid" as const, reasonCode: check.reasonCode };
        }
        const channel = current.channel.toLowerCase();
        const providerChannel: ConversationReplyChannel | undefined = [
          "facebook",
          "fb",
          "messenger",
        ].includes(channel)
          ? "FB"
          : ["instagram", "ig"].includes(channel)
            ? "IG"
            : channel === "whatsapp"
              ? "WhatsApp"
              : undefined;
        if (!providerChannel) return { kind: "unsupported" as const };
        if (message) {
          const updated = await client.query(
            `UPDATE public.messages SET status = 'pending', sender_user_id = $4::uuid
              WHERE id = $1::uuid AND tenant_id = $2::uuid AND conversation_id = $3::uuid
              RETURNING id::text AS id, content, status, created_at AS "createdAt", external_id AS "externalId"`,
            [message.id, dealerId, conversationId, user.id],
          );
          message = updated.rows[0] as typeof message;
        } else {
          const created = await client.query(
            `INSERT INTO public.messages (tenant_id, conversation_id, client_message_id, direction, sender_type, sender_user_id, content, status,provider_attachments)
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'outbound', 'agent', $4::uuid, $5, 'pending',$6::jsonb)
             RETURNING id::text AS id, content, status, created_at AS "createdAt", external_id AS "externalId"`,
            [
              dealerId,
              conversationId,
              clientMessageId,
              user.id,
              content,
              JSON.stringify(
                media
                  ? [
                      {
                        kind: media.kind,
                        mimeType: media.mime_type,
                        filename: media.filename,
                        archiveId: media.id,
                        size: media.byte_length,
                      },
                    ]
                  : [],
              ),
            ],
          );
          message = created.rows[0];
        }
        if (media)
          await client.query(
            "UPDATE public.conversation_media_files SET message_id=$3,attachment_index=0 WHERE tenant_id=$1 AND id=$2",
            [dealerId, media.id, message!.id],
          );
        return {
          kind: "reserved" as const,
          attachment: media
            ? {
                kind: media.kind as "image" | "audio",
                mimeType: media.mime_type as string,
                filename: media.filename as string,
                bytes: media.data as Buffer,
              }
            : undefined,
          message,
          contactId: current.providerContactId,
          providerChannel,
        };
      });

      if (reservation.kind === "media_missing") {
        response
          .status(404)
          .json({ error: "El adjunto no pertenece a esta conversación o usuario." });
        return;
      }
      if (reservation.kind === "opt_out") {
        response.status(409).json({
          error: "El contacto solicitó la baja. No se envió ningún mensaje.",
          reasonCode: "opt_out",
        });
        return;
      }
      if (reservation.kind === "missing") {
        response.status(404).json({ error: "No encontramos la conversación en este dealer." });
        return;
      }
      if (reservation.kind === "closed") {
        response.status(409).json({ error: "La conversación está cerrada." });
        return;
      }
      if (reservation.kind === "unsupported") {
        response.status(422).json({ error: "Este canal no admite respuestas desde la bandeja." });
        return;
      }
      if (reservation.kind === "inventory_invalid") {
        response.status(409).json({
          error:
            "La unidad cambió o no tiene disponibilidad verificada. Revisa el inventario antes de responder.",
          reasonCode: reservation.reasonCode,
        });
        return;
      }
      if (reservation.kind === "key_conflict") {
        response
          .status(409)
          .json({ error: "El identificador de solicitud ya se usó para otro mensaje." });
        return;
      }
      if (reservation.kind === "sent") {
        response.status(200).json({ message: reservation.message, replayed: true });
        return;
      }
      if (reservation.kind === "pending") {
        response.status(202).json({ message: reservation.message, replayed: true });
        return;
      }
      if (reservation.kind === "uncertain") {
        response.status(409).json({
          error:
            "No pudimos confirmar la entrega. Verifica la conversación antes de volver a intentar.",
          message: reservation.message,
        });
        return;
      }

      if (inventoryProof) {
        let check: Awaited<ReturnType<typeof revalidateInventoryOffer>>;
        try {
          check = await revalidateInventoryOffer(this.pool, dealerId, inventoryProof);
        } catch {
          await withTenant(this.pool, dealerId, async (client) => {
            await client.query(
              "UPDATE public.messages SET status='failed' WHERE tenant_id=$1 AND id=$2 AND status='pending'",
              [dealerId, reservation.message.id],
            );
          }).catch(() => undefined);
          response
            .status(503)
            .json({ error: "No pudimos confirmar el inventario. No se envió la respuesta." });
          return;
        }
        if (!check.valid) {
          await withTenant(this.pool, dealerId, async (client) => {
            await client.query(
              "UPDATE public.messages SET status='failed' WHERE tenant_id=$1 AND id=$2 AND status='pending'",
              [dealerId, reservation.message.id],
            );
          });
          response.status(409).json({
            error:
              "La unidad cambió o no tiene disponibilidad verificada. Revisa el inventario antes de responder.",
            reasonCode: check.reasonCode,
          });
          return;
        }
      }

      let delivered: { providerMessageId: string; providerAccountId?: string };
      try {
        delivered = await this.replySender.send({
          conversationId,
          tenantId: dealerId,
          contactId: reservation.contactId,
          content,
          channel: reservation.providerChannel,
          attachment: reservation.attachment,
          clientMessageId,
        });
      } catch (error) {
        const knownRejection =
          error instanceof MetaGraphApiError &&
          (!error.deliveryAttempted ||
            (typeof error.status === "number" && error.status >= 400 && error.status < 500));
        const status = knownRejection
          ? "failed"
          : error instanceof MetaGraphApiError
            ? "uncertain"
            : "failed";
        const failureMessage =
          status === "uncertain"
            ? "No pudimos confirmar la entrega. Verifica la conversación antes de volver a intentar."
            : "No se pudo enviar el mensaje. Puedes intentarlo de nuevo.";
        const failed = await withTenant(this.pool, dealerId, async (client) => {
          const result = await client.query(
            `UPDATE public.messages SET status = $3
              WHERE id = $1::uuid AND tenant_id = $2::uuid
              RETURNING id::text AS id, direction, sender_type AS "senderType", sender_user_id::text AS "senderUserId", content, status, created_at AS "createdAt"`,
            [reservation.message.id, dealerId, status],
          );
          return { ...result.rows[0], senderName: user.display_name };
        }).catch(() => ({
          ...reservation.message,
          status: "pending",
          senderName: user.display_name,
        }));
        response.status(502).json({ error: failureMessage, message: failed });
        return;
      }

      try {
        const saved = await withTenant(this.pool, dealerId, async (client) => {
          await client.query("SELECT set_config('app.user_id', $1, true)", [user.id]);
          await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
            `${dealerId}:${delivered.providerAccountId}:${reservation.contactId}`,
          ]);
          const result = await client.query(
            `UPDATE public.messages SET status = 'sent', external_id = $3, provider_message_id=$3, provider_account_id=$4, provider_recipient_id=$5
              WHERE id = $1::uuid AND tenant_id = $2::uuid
              RETURNING id::text AS id, direction, sender_type AS "senderType", sender_user_id::text AS "senderUserId", content, status, created_at AS "createdAt"`,
            [
              reservation.message.id,
              dealerId,
              delivered.providerMessageId,
              delivered.providerAccountId ?? null,
              reservation.contactId,
            ],
          );
          await client.query(
            "UPDATE public.conversations SET last_activity = now(), read_at = now(), read_by_user_id = $3::uuid WHERE id = $1::uuid AND tenant_id = $2::uuid",
            [conversationId, dealerId, user.id],
          );
          await auditContact(
            client,
            user,
            dealerId,
            "message.sent",
            conversationId,
            "Se envió una respuesta desde la bandeja.",
            request,
          );
          return { ...result.rows[0], senderName: user.display_name };
        });
        response.status(201).json({ message: saved, replayed: false });
      } catch {
        const uncertain = {
          ...reservation.message,
          status: "uncertain",
          senderName: user.display_name,
        };
        await withTenant(this.pool, dealerId, async (client) => {
          await client.query(
            `UPDATE public.messages SET status = 'uncertain', external_id = $3, provider_message_id=$3, provider_account_id=$4, provider_recipient_id=$5
              WHERE id = $1::uuid AND tenant_id = $2::uuid`,
            [
              reservation.message.id,
              dealerId,
              delivered.providerMessageId,
              delivered.providerAccountId ?? null,
              reservation.contactId,
            ],
          );
        }).catch(() => undefined);
        response.status(502).json({
          error:
            "Meta recibió la solicitud, pero no pudimos confirmar el registro. Verifica la conversación antes de volver a intentar.",
          message: uncertain,
        });
      }
    } catch {
      if (!response.headersSent)
        response.status(500).json({ error: "No pudimos procesar la respuesta." });
    }
  }
}
