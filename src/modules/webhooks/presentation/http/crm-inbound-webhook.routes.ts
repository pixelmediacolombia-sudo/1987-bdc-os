import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import express, { type Request, type Response } from "express";
import type { Pool } from "pg";
import {
  duplicateContact,
  lockContactIdentity,
  withTenant,
  dealerUser,
} from "@/features/contacts/presentation/http/contacts.route-helpers";
import {
  crmInboundRequestHash,
  parseCrmInboundContactPayload,
} from "@/modules/webhooks/domain/crm-inbound-webhook";
import { isTenantManager } from "@/features/identity/application/tenant-membership.service";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type InboundResult =
  | { kind: "accepted"; action: "created" | "updated"; contactId: string; duplicate: boolean }
  | { kind: "unauthorized" }
  | { kind: "disabled" }
  | { kind: "conflict" };

export function createCrmInboundWebhookSettingsRouter(
  pool: Pool,
  enabled: boolean,
): express.Router {
  const router = express.Router();
  if (!enabled) return router;
  router.get("/automation/inbound-webhook-settings", async (request, response) => {
    try {
      const user = await dealerUser(pool, request, response);
      if (!user) return;
      const dealerId = typeof request.query.dealerId === "string" ? request.query.dealerId : "";
      if (!UUID.test(dealerId)) {
        response.status(400).json({ error: "Selecciona un dealer válido." });
        return;
      }
      if (!(await isTenantManager(pool, user.id, dealerId))) {
        response
          .status(403)
          .json({ error: "Solo el usuario gestor puede configurar esta automatización." });
        return;
      }
      const settings = await withTenant(
        pool,
        dealerId,
        async (client) =>
          (
            await client.query<{ enabled: boolean; token_hash: string; updated_at: Date | string }>(
              "SELECT enabled,token_hash,updated_at FROM public.crm_inbound_webhook_settings WHERE tenant_id=$1::uuid",
              [dealerId],
            )
          ).rows[0],
      );
      response.json({
        settings: {
          enabled: settings?.enabled ?? false,
          endpointUrl: `http://localhost:3000/webhooks/inbound/${dealerId}/contacts`,
          tokenConfigured: Boolean(settings?.token_hash),
          updatedAt: settings ? new Date(settings.updated_at).toISOString() : null,
          localOnly: true,
        },
      });
    } catch {
      if (!response.headersSent)
        response.status(500).json({ error: "No pudimos cargar el webhook de entrada local." });
    }
  });

  router.put("/automation/inbound-webhook-settings", async (request, response) => {
    try {
      const user = await dealerUser(pool, request, response);
      if (!user) return;
      const dealerId = typeof request.body?.dealerId === "string" ? request.body.dealerId : "";
      if (!UUID.test(dealerId)) {
        response.status(400).json({ error: "Selecciona un dealer válido." });
        return;
      }
      if (!(await isTenantManager(pool, user.id, dealerId))) {
        response
          .status(403)
          .json({ error: "Solo el usuario gestor puede configurar esta automatización." });
        return;
      }
      if (typeof request.body?.enabled !== "boolean") {
        response.status(400).json({ error: "Selecciona si el webhook de entrada queda activo." });
        return;
      }
      const token = typeof request.body?.token === "string" ? request.body.token : "";
      if (token && Buffer.byteLength(token, "utf8") < 32) {
        response.status(400).json({ error: "El token de entrada debe tener al menos 32 bytes." });
        return;
      }
      const result = await withTenant(pool, dealerId, async (client) => {
        const prior = (
          await client.query<{ token_hash: string | null }>(
            "SELECT token_hash FROM public.crm_inbound_webhook_settings WHERE tenant_id=$1::uuid",
            [dealerId],
          )
        ).rows[0];
        const tokenHash = token ? hashToken(token) : prior?.token_hash;
        if (request.body.enabled && !tokenHash) return { missingToken: true as const };
        const saved = await client.query<{
          enabled: boolean;
          token_hash: string;
          updated_at: Date | string;
        }>(
          `INSERT INTO public.crm_inbound_webhook_settings(tenant_id,enabled,token_hash,updated_at)
           VALUES($1::uuid,$2,$3,now()) ON CONFLICT(tenant_id) DO UPDATE SET enabled=EXCLUDED.enabled,
             token_hash=EXCLUDED.token_hash,updated_at=now() RETURNING enabled,token_hash,updated_at`,
          [dealerId, request.body.enabled, tokenHash ?? null],
        );
        return { missingToken: false as const, settings: saved.rows[0]! };
      });
      if (result.missingToken) {
        response
          .status(400)
          .json({ error: "Genera y guarda un token antes de activar el webhook." });
        return;
      }
      response.json({
        settings: {
          enabled: result.settings.enabled,
          endpointUrl: `http://localhost:3000/webhooks/inbound/${dealerId}/contacts`,
          tokenConfigured: Boolean(result.settings.token_hash),
          updatedAt: new Date(result.settings.updated_at).toISOString(),
          localOnly: true,
        },
      });
    } catch {
      if (!response.headersSent)
        response.status(500).json({ error: "No pudimos guardar el webhook de entrada local." });
    }
  });
  return router;
}

export function createCrmInboundWebhookRouter(pool: Pool, enabled: boolean): express.Router {
  const router = express.Router();
  if (!enabled) return router;
  router.post(
    "/:dealerId/contacts",
    express.json({ limit: "16kb", type: "application/json" }),
    async (request, response) => {
      try {
        const dealerId = typeof request.params.dealerId === "string" ? request.params.dealerId : "";
        if (!UUID.test(dealerId)) {
          response.status(404).json({ error: "Webhook de entrada no disponible." });
          return;
        }
        const authorization = request.get("authorization") ?? "";
        const match = /^Bearer\s+([^\s]+)$/i.exec(authorization);
        const token = match?.[1] ?? "";
        if (Buffer.byteLength(token, "utf8") < 32 || Buffer.byteLength(token, "utf8") > 512) {
          response.status(401).json({ error: "Credenciales del webhook no válidas." });
          return;
        }
        const idempotencyKey = request.get("idempotency-key")?.trim() ?? "";
        if (
          !idempotencyKey ||
          idempotencyKey.length > 160 ||
          !/^[\x21-\x7E]+$/.test(idempotencyKey)
        ) {
          response.status(400).json({
            error: "Incluye un encabezado Idempotency-Key de hasta 160 caracteres imprimibles.",
          });
          return;
        }
        const parsed = parseCrmInboundContactPayload(request.body);
        if (!parsed.value || parsed.error) {
          response.status(400).json({ error: parsed.error ?? "Revisa el cuerpo del webhook." });
          return;
        }
        const fingerprint = crmInboundRequestHash(parsed.value);
        const result = await withTenant(pool, dealerId, async (client): Promise<InboundResult> => {
          const settings = (
            await client.query<{ enabled: boolean; token_hash: string }>(
              "SELECT enabled,token_hash FROM public.crm_inbound_webhook_settings WHERE tenant_id=$1::uuid",
              [dealerId],
            )
          ).rows[0];
          if (!settings?.enabled) return { kind: "disabled" };
          if (!safeEqual(hashToken(token), settings.token_hash)) return { kind: "unauthorized" };
          await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
            `crm-inbound:${dealerId}:${idempotencyKey}`,
          ]);
          const previous = (
            await client.query<{
              request_hash: string;
              contact_id: string;
              action: "created" | "updated";
            }>(
              "SELECT request_hash,contact_id::text,action FROM public.crm_inbound_webhook_requests WHERE tenant_id=$1::uuid AND idempotency_key=$2",
              [dealerId, idempotencyKey],
            )
          ).rows[0];
          if (previous)
            return previous.request_hash === fingerprint
              ? {
                  kind: "accepted",
                  action: previous.action,
                  contactId: previous.contact_id,
                  duplicate: true,
                }
              : { kind: "conflict" };

          await client.query("SELECT set_config('app.automation_origin','generic_webhook',true)");
          const contact = parsed.value!.contact;
          await lockContactIdentity(client, dealerId, contact);
          const providerContactId = parsed.value!.externalId
            ? `manual:webhook:${parsed.value!.source ?? "generic"}:${parsed.value!.externalId}`
            : null;
          const providerMatch = providerContactId
            ? (
                await client.query<{ id: string }>(
                  "SELECT id::text FROM public.contacts WHERE tenant_id=$1::uuid AND provider_contact_id=$2 LIMIT 1",
                  [dealerId, providerContactId],
                )
              ).rows[0]?.id
            : undefined;
          const duplicateId = providerMatch ?? (await duplicateContact(client, dealerId, contact));
          let action: "created" | "updated";
          let contactId: string;
          if (duplicateId) {
            if (await duplicateContact(client, dealerId, contact, duplicateId))
              return { kind: "conflict" };
            const updated = await client.query<{ id: string }>(
              `UPDATE public.contacts SET display_name=COALESCE($3,display_name),phone=COALESCE($4,phone),
               email=COALESCE($5,email),preferred_language=COALESCE($6,preferred_language),updated_at=now()
             WHERE tenant_id=$1::uuid AND id=$2::uuid RETURNING id::text`,
              [
                dealerId,
                duplicateId,
                contact.displayName ?? null,
                contact.phone ?? null,
                contact.email ?? null,
                contact.preferredLanguage ?? null,
              ],
            );
            if (!updated.rows[0]) return { kind: "conflict" };
            contactId = updated.rows[0].id;
            action = "updated";
          } else {
            const created = await client.query<{ id: string }>(
              `INSERT INTO public.contacts(tenant_id,provider_contact_id,display_name,phone,email,preferred_language,consent_state)
             VALUES($1::uuid,$2,$3,$4,$5,$6,'unknown') RETURNING id::text`,
              [
                dealerId,
                providerContactId ?? `manual:webhook:${randomUUID()}`,
                contact.displayName,
                contact.phone ?? null,
                contact.email ?? null,
                contact.preferredLanguage ?? "unknown",
              ],
            );
            contactId = created.rows[0]!.id;
            action = "created";
          }
          await client.query(
            `INSERT INTO public.crm_inbound_webhook_requests(tenant_id,idempotency_key,request_hash,contact_id,action)
           VALUES($1::uuid,$2,$3,$4::uuid,$5)`,
            [dealerId, idempotencyKey, fingerprint, contactId, action],
          );
          return { kind: "accepted", action, contactId, duplicate: false };
        });
        if (result.kind === "disabled") {
          response.status(404).json({ error: "Webhook de entrada no disponible." });
          return;
        }
        if (result.kind === "unauthorized") {
          response.status(401).json({ error: "Credenciales del webhook no válidas." });
          return;
        }
        if (result.kind === "conflict") {
          response.status(409).json({
            error:
              "La clave idempotente ya se usó con otros datos o existe un conflicto de contacto.",
          });
          return;
        }
        response.status(result.action === "created" && !result.duplicate ? 201 : 200).json({
          ok: true,
          action: result.action,
          contactId: result.contactId,
          duplicate: result.duplicate,
        });
      } catch {
        if (!response.headersSent)
          response.status(500).json({ error: "No pudimos procesar el webhook de entrada." });
      }
    },
  );
  return router;
}

function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function safeEqual(left: string, right: string): boolean {
  if (!/^[a-f0-9]{64}$/i.test(left) || !/^[a-f0-9]{64}$/i.test(right)) return false;
  return timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex"));
}
