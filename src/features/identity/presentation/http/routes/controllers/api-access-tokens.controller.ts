import type { Request, Response } from "express";
import type { Pool } from "pg";
import type { IdentityUser } from "../route-helpers";

const node_crypto_1: typeof import("node:crypto") = require("node:crypto");
const route_helpers_1: typeof import("../route-helpers") = require("../route-helpers");
const tenant_membership_service_1: typeof import("@/features/identity/application/tenant-membership.service") = require("@/features/identity/application/tenant-membership.service");
const tenant_transaction_1: typeof import("@/features/identity/infrastructure/persistence/postgres/tenant-transaction") = require("@/features/identity/infrastructure/persistence/postgres/tenant-transaction");
const contacts_route_helpers_1: typeof import("@/features/contacts/presentation/http/contacts.route-helpers") = require("@/features/contacts/presentation/http/contacts.route-helpers");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DELEGABLE_API_SCOPES = [
  "contacts:read",
  "contacts:write",
  "conversations:read",
  "opportunities:read",
  "tasks:read",
  "appointments:read",
  "reports:read",
  "notifications:read",
  "webhooks:read",
  "automations:read",
  "agents:read",
  "settings:profile:read",
  "meta:connection:read",
  "meta:capi:read",
];
const ALLOWED_SCOPES = new Set(DELEGABLE_API_SCOPES);

function dealerUser(user: IdentityUser | undefined, response: Response): user is IdentityUser {
  if (!user) {
    response.status(401).json({ error: "Inicia sesión para continuar." });
    return false;
  }
  if (user.account_type !== "user") {
    response.status(403).json({ error: "Esta acción requiere una cuenta de asesor." });
    return false;
  }
  return true;
}

async function sessionUser(
  pool: Pool,
  request: Request,
  response: Response,
): Promise<IdentityUser | undefined> {
  const user = await (0, route_helpers_1.activeSession)(pool, request);
  return dealerUser(user, response) ? user : undefined;
}

type ResolvedApiToken = {
  id: string;
  user_id: string;
  tenant_id: string;
  scopes: string[];
  email: string;
  display_name: string;
};

type ApiTokenRejectionReason =
  | "missing_bearer"
  | "invalid_token"
  | "rate_limited"
  | "missing_scope"
  | "membership_removed"
  | "dealer_inactive";
const rejectionSummaries: Record<ApiTokenRejectionReason, string> = {
  missing_bearer: "Solicitud API rechazada: falta un bearer válido.",
  invalid_token: "Solicitud API rechazada: token inválido, vencido o revocado.",
  rate_limited: "Solicitud API rechazada: cuota del token excedida.",
  missing_scope: "Solicitud API rechazada: alcance insuficiente.",
  membership_removed: "Solicitud API rechazada: membresía del asesor ausente.",
  dealer_inactive: "Solicitud API rechazada: dealer inactivo.",
};

async function denyBearer(
  pool: Pool,
  request: Request,
  response: Response,
  status: number,
  error: string,
  reason: ApiTokenRejectionReason,
  token?: ResolvedApiToken,
): Promise<void> {
  const referenceId = node_crypto_1.randomUUID();
  response.setHeader("X-Correlation-Id", referenceId);
  response.setHeader("Cache-Control", "no-store");
  try {
    await pool.query(
      `INSERT INTO public.admin_audit_events
      (actor_user_id, actor_email, actor_name, target_tenant_id, entity_id, category, action, outcome, summary, reference_id)
      VALUES ($1, $2, $3, $4, $5, 'security', 'dealer.api_token_request_rejected', 'failure', $6, $7)`,
      [
        token?.user_id ?? null,
        token?.email ?? "api-client@hgs.invalid",
        token?.display_name ?? "Cliente API no identificado",
        token?.tenant_id ?? null,
        token?.id ?? null,
        rejectionSummaries[reason],
        referenceId,
      ],
    );
  } catch {
    console.error("Could not record rejected API token request");
  }
  response.status(status).json({ error });
}

async function bearerToken(
  pool: Pool,
  request: Request,
  response: Response,
  requiredScope: string,
): Promise<ResolvedApiToken | undefined> {
  const match = request.get("authorization")?.match(/^Bearer\s+(hgs_[A-Za-z0-9_-]{40,})$/i);
  if (!match) {
    await denyBearer(
      pool,
      request,
      response,
      401,
      "Se requiere un token Bearer válido.",
      "missing_bearer",
    );
    return;
  }
  const result = await pool.query(
    `UPDATE public.dealer_api_access_tokens t
        SET last_used_at = now(),
            usage_count = CASE WHEN t.usage_window_started_at < date_trunc('minute', now()) THEN 1 ELSE t.usage_count + 1 END,
            usage_window_started_at = CASE WHEN t.usage_window_started_at < date_trunc('minute', now()) THEN date_trunc('minute', now()) ELSE t.usage_window_started_at END
       FROM public.app_users u
      WHERE t.token_hash = $1 AND t.user_id = u.id AND u.status = 'active'
        AND t.revoked_at IS NULL AND t.expires_at > now()
        AND (t.usage_window_started_at < date_trunc('minute', now()) OR t.usage_count < 120)
      RETURNING t.id::text, t.user_id::text, t.tenant_id::text, t.scopes, u.email, u.display_name`,
    [(0, route_helpers_1.tokenDigest)(match[1])],
  );
  const token = result.rows[0];
  if (!token) {
    const valid = await pool.query<ResolvedApiToken>(
      `SELECT t.id::text, t.user_id::text, t.tenant_id::text, t.scopes, u.email, u.display_name
      FROM public.dealer_api_access_tokens t JOIN public.app_users u ON u.id=t.user_id
      WHERE t.token_hash=$1 AND u.status='active' AND t.revoked_at IS NULL AND t.expires_at>now()`,
      [(0, route_helpers_1.tokenDigest)(match[1])],
    );
    if (valid.rows[0]) {
      await denyBearer(
        pool,
        request,
        response,
        429,
        "El token alcanzó el límite de 120 solicitudes por minuto.",
        "rate_limited",
        valid.rows[0],
      );
      return;
    }
    await denyBearer(
      pool,
      request,
      response,
      401,
      "El token no es válido, está vencido o fue revocado.",
      "invalid_token",
    );
    return;
  }
  if (!token.scopes.includes(requiredScope)) {
    await denyBearer(
      pool,
      request,
      response,
      403,
      "El token no tiene el alcance requerido.",
      "missing_scope",
      token,
    );
    return;
  }
  if (
    !(await (0, tenant_membership_service_1.isTenantMember)(pool, token.user_id, token.tenant_id))
  ) {
    await denyBearer(
      pool,
      request,
      response,
      403,
      "La cuenta ya no pertenece al dealer autorizado.",
      "membership_removed",
      token,
    );
    return;
  }
  const tenant = await (0, tenant_transaction_1.withTenant)(pool, token.tenant_id, (client) =>
    client.query(
      "SELECT status = 'active' AS active FROM public.tenants WHERE dealer_id = $1::uuid",
      [token.tenant_id],
    ),
  );
  if (!tenant.rows[0]?.active) {
    await denyBearer(
      pool,
      request,
      response,
      403,
      "El dealer no está activo.",
      "dealer_inactive",
      token,
    );
    return;
  }
  return token;
}

export class ApiAccessTokensController {
  constructor(private readonly pool: Pool) {}

  async listApiTokens(request: Request, response: Response): Promise<void> {
    const pool = this.pool;
    try {
      const user = await sessionUser(pool, request, response);
      if (!user) return;
      const dealerId = typeof request.query.dealerId === "string" ? request.query.dealerId : "";
      if (
        !UUID.test(dealerId) ||
        !(await (0, tenant_membership_service_1.isTenantMember)(pool, user.id, dealerId))
      ) {
        response.status(403).json({ error: "No tienes acceso a este dealer." });
        return;
      }
      const result = await (0, tenant_transaction_1.withTenant)(pool, dealerId, (client) =>
        client.query(
          `SELECT id::text, name, token_prefix AS prefix, scopes, created_at AS "createdAt",
                last_used_at AS "lastUsedAt", expires_at AS "expiresAt",
                CASE WHEN revoked_at IS NOT NULL THEN 'revoked' WHEN expires_at <= now() THEN 'expired' ELSE 'active' END AS status
           FROM public.dealer_api_access_tokens
          WHERE user_id = $1::uuid AND tenant_id = $2::uuid ORDER BY created_at DESC`,
          [user.id, dealerId],
        ),
      );
      response.json({ tokens: result.rows });
    } catch {
      response.status(500).json({ error: "No pudimos cargar tus tokens." });
    }
  }

  async createApiToken(request: Request, response: Response): Promise<void> {
    const pool = this.pool;
    try {
      const user = await sessionUser(pool, request, response);
      if (!user) return;
      const { name, dealerId, scopes, expiresInDays } = request.body ?? {};
      if (typeof name !== "string" || !name.trim() || name.trim().length > 80) {
        response.status(400).json({ error: "El nombre debe tener entre 1 y 80 caracteres." });
        return;
      }
      if (
        typeof dealerId !== "string" ||
        !UUID.test(dealerId) ||
        !(await (0, tenant_membership_service_1.isTenantMember)(pool, user.id, dealerId))
      ) {
        response.status(403).json({ error: "No tienes acceso a este dealer." });
        return;
      }
      if (
        !Array.isArray(scopes) ||
        scopes.length < 1 ||
        scopes.length > exports.DELEGABLE_API_SCOPES.length ||
        scopes.some((scope) => typeof scope !== "string" || !ALLOWED_SCOPES.has(scope)) ||
        new Set(scopes).size !== scopes.length
      ) {
        response.status(400).json({
          error: "Selecciona uno o más alcances disponibles. No se concede ninguno por defecto.",
        });
        return;
      }
      if (![30, 90, 365].includes(expiresInDays)) {
        response.status(400).json({ error: "El vencimiento debe ser 30, 90 o 365 días." });
        return;
      }
      const activeDealer = await (0, tenant_transaction_1.withTenant)(pool, dealerId, (client) =>
        client.query(
          "SELECT status = 'active' AS active FROM public.tenants WHERE dealer_id = $1::uuid",
          [dealerId],
        ),
      );
      if (!activeDealer.rows[0]?.active) {
        response.status(403).json({ error: "Solo puedes crear tokens para un dealer activo." });
        return;
      }
      const secret = `hgs_${(0, node_crypto_1.randomBytes)(32).toString("base64url")}`;
      const result = await (0, tenant_transaction_1.withTenant)(pool, dealerId, async (client) => {
        const inserted = await client.query(
          `INSERT INTO public.dealer_api_access_tokens (user_id, tenant_id, name, token_hash, token_prefix, scopes, expires_at)
           VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6::text[], now() + ($7::int * interval '1 day'))
           RETURNING id::text, user_id::text, tenant_id::text, name, token_prefix, scopes, expires_at, 'active' AS status`,
          [
            user.id,
            dealerId,
            name.trim(),
            (0, route_helpers_1.tokenDigest)(secret),
            secret.slice(0, 12),
            scopes,
            expiresInDays,
          ],
        );
        const tenant = await client.query(
          "SELECT dealer_name FROM public.tenants WHERE dealer_id = $1::uuid",
          [dealerId],
        );
        await (0, route_helpers_1.appendAudit)(client, {
          actor: user,
          dealerId,
          dealerName: tenant.rows[0]?.dealer_name,
          category: "security",
          action: "dealer.api_token_created",
          summary: "Se emitió un token API con alcances seleccionados para la cuenta del asesor.",
          referenceId: (0, route_helpers_1.auditReference)(request),
          entityId: inserted.rows[0]?.id,
        });
        return inserted;
      });
      const token = result.rows[0];
      response.setHeader("Cache-Control", "no-store");
      response.status(201).json({
        token: {
          id: token.id,
          name: token.name,
          prefix: token.token_prefix,
          scopes: token.scopes,
          expiresAt: token.expires_at,
        },
        secret,
        warning: "Copia este token ahora; no volverá a mostrarse.",
      });
    } catch {
      response.status(500).json({ error: "No pudimos crear el token." });
    }
  }

  async rotateApiToken(request: Request, response: Response): Promise<void> {
    const pool = this.pool;
    try {
      const user = await sessionUser(pool, request, response);
      if (!user) return;
      const dealerId = typeof request.query.dealerId === "string" ? request.query.dealerId : "";
      const tokenId = typeof request.params.id === "string" ? request.params.id : "";
      if (
        !UUID.test(dealerId) ||
        !UUID.test(tokenId) ||
        !(await (0, tenant_membership_service_1.isTenantMember)(pool, user.id, dealerId))
      ) {
        response.status(403).json({ error: "No tienes acceso a este token." });
        return;
      }

      const secret = `hgs_${(0, node_crypto_1.randomBytes)(32).toString("base64url")}`;
      const rotation = await (0, tenant_transaction_1.withTenant)(
        pool,
        dealerId,
        async (client) => {
          const existing = await client.query(
            `SELECT id::text, name, scopes, expires_at
          FROM public.dealer_api_access_tokens
          WHERE id = $1::uuid AND user_id = $2::uuid AND tenant_id = $3::uuid
            AND revoked_at IS NULL AND expires_at > now()
          FOR UPDATE`,
            [tokenId, user.id, dealerId],
          );
          const current = existing.rows[0];
          if (!current) return { missing: true as const };

          const activeDealer = await client.query(
            "SELECT status = 'active' AS active FROM public.tenants WHERE dealer_id = $1::uuid",
            [dealerId],
          );
          if (!activeDealer.rows[0]?.active) return { inactive: true as const };

          const inserted = await client.query(
            `INSERT INTO public.dealer_api_access_tokens
            (user_id, tenant_id, name, token_hash, token_prefix, scopes, expires_at)
          VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6::text[], $7)
          RETURNING id::text, name, token_prefix, scopes, expires_at`,
            [
              user.id,
              dealerId,
              current.name,
              (0, route_helpers_1.tokenDigest)(secret),
              secret.slice(0, 12),
              current.scopes,
              current.expires_at,
            ],
          );
          const replacement = inserted.rows[0];
          const tenant = await client.query(
            "SELECT dealer_name FROM public.tenants WHERE dealer_id = $1::uuid",
            [dealerId],
          );
          await (0, route_helpers_1.appendAudit)(client, {
            actor: user,
            dealerId,
            dealerName: tenant.rows[0]?.dealer_name,
            category: "security",
            action: "dealer.api_token_rotated",
            summary: "Se rotó un token API; el anterior dejó de funcionar.",
            referenceId: (0, route_helpers_1.auditReference)(request),
            entityId: replacement.id,
          });
          const removed = await client.query(
            `DELETE FROM public.dealer_api_access_tokens
          WHERE id = $1::uuid AND user_id = $2::uuid AND tenant_id = $3::uuid`,
            [tokenId, user.id, dealerId],
          );
          if (!removed.rowCount) throw new Error("The previous API token could not be removed");
          return { replacement };
        },
      );

      if ("missing" in rotation) {
        response
          .status(404)
          .json({ error: "No encontramos un token activo de tu cuenta para rotar." });
        return;
      }
      if ("inactive" in rotation) {
        response.status(403).json({ error: "Solo puedes rotar tokens de un dealer activo." });
        return;
      }
      response.setHeader("Cache-Control", "no-store");
      response.status(201).json({
        token: {
          id: rotation.replacement.id,
          name: rotation.replacement.name,
          prefix: rotation.replacement.token_prefix,
          scopes: rotation.replacement.scopes,
          expiresAt: rotation.replacement.expires_at,
        },
        secret,
        warning: "Copia este token ahora; no volverá a mostrarse.",
      });
    } catch {
      response.status(500).json({ error: "No pudimos rotar el token." });
    }
  }

  async deleteApiToken(request: Request, response: Response): Promise<void> {
    const pool = this.pool;
    try {
      const user = await sessionUser(pool, request, response);
      if (!user) return;
      const dealerId = typeof request.query.dealerId === "string" ? request.query.dealerId : "";
      const tokenId = typeof request.params.id === "string" ? request.params.id : "";
      if (
        !UUID.test(dealerId) ||
        !UUID.test(tokenId) ||
        !(await (0, tenant_membership_service_1.isTenantMember)(pool, user.id, dealerId))
      ) {
        response.status(403).json({ error: "No tienes acceso a este token." });
        return;
      }
      const result = await (0, tenant_transaction_1.withTenant)(pool, dealerId, async (client) => {
        const existing = await client.query(
          `SELECT id::text FROM public.dealer_api_access_tokens
            WHERE id = $1::uuid AND user_id = $2::uuid AND tenant_id = $3::uuid FOR UPDATE`,
          [tokenId, user.id, dealerId],
        );
        if (existing.rowCount) {
          const tenant = await client.query(
            "SELECT dealer_name FROM public.tenants WHERE dealer_id = $1::uuid",
            [dealerId],
          );
          await (0, route_helpers_1.appendAudit)(client, {
            actor: user,
            dealerId,
            dealerName: tenant.rows[0]?.dealer_name,
            category: "security",
            action: "dealer.api_token_revoked",
            summary: "Se revocó y eliminó permanentemente un token API de la cuenta del asesor.",
            referenceId: (0, route_helpers_1.auditReference)(request),
            entityId: tokenId,
          });
          await client.query(
            `DELETE FROM public.dealer_api_access_tokens
            WHERE id = $1::uuid AND user_id = $2::uuid AND tenant_id = $3::uuid`,
            [tokenId, user.id, dealerId],
          );
        }
        return existing;
      });
      if (!result.rowCount) {
        response.status(404).json({ error: "No encontramos un token activo de tu cuenta." });
        return;
      }
      response.status(204).end();
    } catch {
      response.status(500).json({ error: "No pudimos revocar el token." });
    }
  }

  async getContacts(request: Request, response: Response): Promise<void> {
    const pool = this.pool;
    try {
      const token = await bearerToken(pool, request, response, "contacts:read");
      if (!token) return;
      const limitValue = Number(request.query.limit ?? 25),
        offsetValue = Number(request.query.offset ?? 0);
      if (
        !Number.isInteger(limitValue) ||
        limitValue < 1 ||
        limitValue > 100 ||
        !Number.isInteger(offsetValue) ||
        offsetValue < 0 ||
        offsetValue > 100000
      ) {
        response
          .status(400)
          .json({ error: "limit debe estar entre 1 y 100 y offset no puede ser negativo." });
        return;
      }
      const data = await (0, tenant_transaction_1.withTenant)(
        pool,
        token.tenant_id,
        async (client) => {
          const count = await client.query(
            "SELECT count(*)::int AS total FROM public.contacts WHERE tenant_id = $1::uuid",
            [token.tenant_id],
          );
          const contacts = await client.query(
            `SELECT id::text, display_name AS "displayName", phone, email,
                  preferred_language AS "preferredLanguage", consent_state AS "consentState", created_at AS "createdAt", updated_at AS "updatedAt"
             FROM public.contacts WHERE tenant_id = $1::uuid ORDER BY updated_at DESC, id LIMIT $2 OFFSET $3`,
            [token.tenant_id, limitValue, offsetValue],
          );
          return { contacts: contacts.rows, total: count.rows[0]?.total ?? 0 };
        },
      );
      response.json({ ...data, limit: limitValue, offset: offsetValue });
    } catch {
      if (!response.headersSent)
        response.status(500).json({ error: "No pudimos cargar los contactos." });
    }
  }

  async createContact(request: Request, response: Response): Promise<void> {
    const pool = this.pool;
    try {
      const token = await bearerToken(pool, request, response, "contacts:write");
      if (!token) return;
      const body = request.body;
      if (
        !body ||
        typeof body !== "object" ||
        Array.isArray(body) ||
        Object.keys(body).some(
          (key) => !["displayName", "phone", "email", "preferredLanguage"].includes(key),
        )
      ) {
        response
          .status(400)
          .json({ error: "Envía solo nombre, teléfono, correo e idioma preferido." });
        return;
      }
      const parsed = contacts_route_helpers_1.parseContactInput(body);
      if (!parsed.value || parsed.error) {
        response.status(400).json({ error: parsed.error ?? "Revisa los datos del contacto." });
        return;
      }
      const input = parsed.value;
      if (!input.displayName?.trim()) {
        response.status(400).json({ error: "Escribe el nombre del contacto." });
        return;
      }
      if (!contacts_route_helpers_1.hasReachableAddress(input)) {
        response
          .status(400)
          .json({ error: "Añade un teléfono o correo para identificar el contacto." });
        return;
      }
      const actor: IdentityUser = {
        id: token.user_id,
        email: token.email,
        display_name: token.display_name,
        account_type: "user",
      };
      const created = await (0, tenant_transaction_1.withTenant)(
        pool,
        token.tenant_id,
        async (client) => {
          await client.query("SELECT set_config('app.user_id', $1, true)", [token.user_id]);
          await contacts_route_helpers_1.lockContactIdentity(client, token.tenant_id, input);
          const duplicate = await contacts_route_helpers_1.duplicateContact(
            client,
            token.tenant_id,
            input,
          );
          if (duplicate) return { duplicate };
          const result = await client.query(
            `INSERT INTO public.contacts (tenant_id, provider_contact_id, display_name, phone, email, preferred_language, consent_state)
           VALUES ($1::uuid, $2, $3, $4, $5, $6, 'unknown') RETURNING id::text`,
            [
              token.tenant_id,
              `manual:${node_crypto_1.randomUUID()}`,
              input.displayName,
              input.phone ?? null,
              input.email ?? null,
              input.preferredLanguage ?? "unknown",
            ],
          );
          const id = result.rows[0]?.id;
          if (!id) throw new Error("Contact creation did not return a record");
          const contact = await contacts_route_helpers_1.loadContactSummary(
            client,
            token.tenant_id,
            id,
          );
          if (!contact) throw new Error("Created contact could not be loaded");
          await contacts_route_helpers_1.auditContact(
            client,
            actor,
            token.tenant_id,
            "contact.created",
            id,
            "Se creó el contacto mediante un token API.",
            request,
          );
          return { contact };
        },
      );
      if ("duplicate" in created) {
        response.status(409).json({
          error: "Ya existe un contacto con ese teléfono o correo.",
          contactId: created.duplicate,
        });
        return;
      }
      response.status(201).json({ contact: created.contact });
    } catch (error) {
      if ((error as { code?: string })?.code === "23505") {
        response.status(409).json({ error: "Ya existe un contacto con esos datos." });
        return;
      }
      if (!response.headersSent)
        response.status(500).json({ error: "No pudimos crear el contacto." });
    }
  }

  async updateContact(request: Request, response: Response): Promise<void> {
    const pool = this.pool;
    try {
      const token = await bearerToken(pool, request, response, "contacts:write");
      if (!token) return;
      const contactId =
        typeof request.params.contactId === "string" ? request.params.contactId : "";
      if (!UUID.test(contactId)) {
        response.status(400).json({ error: "El contacto no es válido." });
        return;
      }
      const body = request.body;
      if (
        !body ||
        typeof body !== "object" ||
        Array.isArray(body) ||
        Object.keys(body).some(
          (key) => !["displayName", "phone", "email", "preferredLanguage"].includes(key),
        )
      ) {
        response
          .status(400)
          .json({ error: "Envía solo nombre, teléfono, correo e idioma preferido." });
        return;
      }
      const parsed = contacts_route_helpers_1.parseContactInput(body);
      if (!parsed.value || parsed.error) {
        response.status(400).json({ error: parsed.error ?? "Revisa los datos del contacto." });
        return;
      }
      const input = parsed.value;
      const fields = Object.keys(input) as Array<keyof typeof input>;
      if (!fields.length) {
        response.status(400).json({ error: "No hay cambios para guardar." });
        return;
      }
      const actor: IdentityUser = {
        id: token.user_id,
        email: token.email,
        display_name: token.display_name,
        account_type: "user",
      };
      const result = await (0, tenant_transaction_1.withTenant)(
        pool,
        token.tenant_id,
        async (client) => {
          await client.query("SELECT set_config('app.user_id', $1, true)", [token.user_id]);
          const currentResult = await client.query(
            `SELECT id::text, phone, email, provider_contact_id FROM public.contacts WHERE id=$1::uuid AND tenant_id=$2::uuid FOR UPDATE`,
            [contactId, token.tenant_id],
          );
          const current = currentResult.rows[0];
          if (!current) return { missing: true as const };
          const next = {
            phone: input.phone === undefined ? current.phone : input.phone,
            email: input.email === undefined ? current.email : input.email,
          };
          if (
            !contacts_route_helpers_1.hasReachableAddress(next) &&
            current.provider_contact_id.startsWith("manual:")
          )
            return { invalid: true as const };
          await contacts_route_helpers_1.lockContactIdentity(client, token.tenant_id, next);
          const duplicate = await contacts_route_helpers_1.duplicateContact(
            client,
            token.tenant_id,
            next,
            contactId,
          );
          if (duplicate) return { duplicate };
          const columns: Record<string, string> = {
            displayName: "display_name",
            phone: "phone",
            email: "email",
            preferredLanguage: "preferred_language",
          };
          const values: unknown[] = [contactId, token.tenant_id];
          const assignments = fields.map((field) => {
            values.push(
              field === "preferredLanguage" ? (input[field] ?? "unknown") : (input[field] ?? null),
            );
            return `${columns[field]}=$${values.length}`;
          });
          const saved = await client.query(
            `UPDATE public.contacts SET ${assignments.join(", ")}, updated_at=now() WHERE id=$1::uuid AND tenant_id=$2::uuid RETURNING id::text`,
            values,
          );
          if (!saved.rows[0]) return { missing: true as const };
          const contact = await contacts_route_helpers_1.loadContactSummary(
            client,
            token.tenant_id,
            contactId,
          );
          if (!contact) throw new Error("Updated contact could not be loaded");
          await contacts_route_helpers_1.auditContact(
            client,
            actor,
            token.tenant_id,
            "contact.updated",
            contactId,
            `Se actualizaron campos de la ficha mediante API: ${fields.join(", ")}.`,
            request,
          );
          return { contact };
        },
      );
      if ("missing" in result) {
        response.status(404).json({ error: "No encontramos ese contacto en este dealer." });
        return;
      }
      if ("invalid" in result) {
        response.status(400).json({ error: "El contacto debe conservar un teléfono o correo." });
        return;
      }
      if ("duplicate" in result) {
        response.status(409).json({
          error: "Otro contacto ya usa ese teléfono o correo.",
          contactId: result.duplicate,
        });
        return;
      }
      response.status(200).json({ contact: result.contact });
    } catch (error) {
      if ((error as { code?: string })?.code === "23505") {
        response.status(409).json({ error: "Otro contacto ya usa esos datos." });
        return;
      }
      if (!response.headersSent)
        response.status(500).json({ error: "No pudimos actualizar el contacto." });
    }
  }

  async getConversations(request: Request, response: Response): Promise<void> {
    const pool = this.pool;
    try {
      const token = await bearerToken(pool, request, response, "conversations:read");
      if (!token) return;
      const data = await (0, tenant_transaction_1.withTenant)(pool, token.tenant_id, (client) =>
        client.query(
          `SELECT cv.id::text,cv.contact_id::text AS "contactId",c.display_name AS "contactName",cv.channel,cv.state,
                cv.assigned_user_id::text AS "assignedUserId",cv.last_activity AS "lastActivity"
           FROM public.conversations cv JOIN public.contacts c ON c.tenant_id=cv.tenant_id AND c.id=cv.contact_id
          WHERE cv.tenant_id=$1::uuid ORDER BY cv.last_activity DESC NULLS LAST,cv.id LIMIT 100`,
          [token.tenant_id],
        ),
      );
      response.json({ conversations: data.rows });
    } catch {
      response.status(500).json({ error: "No pudimos cargar las conversaciones." });
    }
  }

  async getOpportunities(request: Request, response: Response): Promise<void> {
    const pool = this.pool;
    try {
      const token = await bearerToken(pool, request, response, "opportunities:read");
      if (!token) return;
      const data = await (0, tenant_transaction_1.withTenant)(pool, token.tenant_id, (client) =>
        client.query(
          `SELECT o.id::text,o.contact_id::text AS "contactId",c.display_name AS "contactName",o.title,o.stage,o.amount_cents AS "amountCents",o.currency_code AS currency,
                o.assigned_user_id::text AS "assignedUserId",o.next_action_at AS "nextActionAt",o.created_at AS "createdAt",o.updated_at AS "updatedAt"
           FROM public.opportunities o LEFT JOIN public.contacts c ON c.tenant_id=o.tenant_id AND c.id=o.contact_id
          WHERE o.tenant_id=$1::uuid AND o.archived_at IS NULL ORDER BY o.updated_at DESC,o.id LIMIT 100`,
          [token.tenant_id],
        ),
      );
      response.json({ opportunities: data.rows });
    } catch {
      response.status(500).json({ error: "No pudimos cargar las oportunidades." });
    }
  }

  async getTasks(request: Request, response: Response): Promise<void> {
    const pool = this.pool;
    try {
      const token = await bearerToken(pool, request, response, "tasks:read");
      if (!token) return;
      const data = await (0, tenant_transaction_1.withTenant)(pool, token.tenant_id, (client) =>
        client.query(
          `SELECT id::text,title,description,status,contact_id::text AS "contactId",assigned_user_id::text AS "assignedUserId",due_at AS "dueAt",created_at AS "createdAt"
           FROM public.crm_tasks WHERE tenant_id=$1::uuid ORDER BY created_at DESC,id LIMIT 100`,
          [token.tenant_id],
        ),
      );
      response.json({ tasks: data.rows });
    } catch {
      response.status(500).json({ error: "No pudimos cargar las tareas." });
    }
  }

  async getAppointments(request: Request, response: Response): Promise<void> {
    const pool = this.pool;
    try {
      const token = await bearerToken(pool, request, response, "appointments:read");
      if (!token) return;
      const from = typeof request.query.from === "string" ? new Date(request.query.from) : null;
      const to = typeof request.query.to === "string" ? new Date(request.query.to) : null;
      if (
        !from ||
        !to ||
        !Number.isFinite(from.getTime()) ||
        !Number.isFinite(to.getTime()) ||
        to <= from ||
        to.getTime() - from.getTime() > 93 * 86400000
      ) {
        response.status(400).json({ error: "Indica un rango válido de hasta 93 días." });
        return;
      }
      const data = await (0, tenant_transaction_1.withTenant)(pool, token.tenant_id, (client) =>
        client.query(
          `SELECT a.id::text,a.contact_id::text AS "contactId",a.title,a.starts_at AS "startsAt",a.ends_at AS "endsAt",a.status,a.location,
                a.assigned_user_id::text AS "assignedUserId"
           FROM public.appointments a WHERE a.tenant_id=$1::uuid AND a.starts_at<$3 AND a.ends_at>$2 ORDER BY a.starts_at LIMIT 500`,
          [token.tenant_id, from.toISOString(), to.toISOString()],
        ),
      );
      response.json({ appointments: data.rows });
    } catch {
      response.status(500).json({ error: "No pudimos cargar las citas." });
    }
  }

  async getContactReports(request: Request, response: Response): Promise<void> {
    const pool = this.pool;
    try {
      const token = await bearerToken(pool, request, response, "reports:read");
      if (!token) return;
      const data = await (0, tenant_transaction_1.withTenant)(
        pool,
        token.tenant_id,
        async (client) => {
          const counts = await client.query(
            `SELECT count(*)::int AS total,count(*) FILTER (WHERE email IS NOT NULL)::int AS "withEmail",count(*) FILTER (WHERE phone IS NOT NULL)::int AS "withPhone"
             FROM public.contacts WHERE tenant_id=$1::uuid`,
            [token.tenant_id],
          );
          const channels = await client.query(
            "SELECT lower(channel) AS channel,count(*)::int AS total FROM public.conversations WHERE tenant_id=$1::uuid GROUP BY lower(channel) ORDER BY lower(channel)",
            [token.tenant_id],
          );
          return { ...counts.rows[0], channels: channels.rows };
        },
      );
      response.json({ report: data });
    } catch {
      response.status(500).json({ error: "No pudimos cargar el reporte." });
    }
  }

  async getNotifications(request: Request, response: Response): Promise<void> {
    const pool = this.pool;
    try {
      const token = await bearerToken(pool, request, response, "notifications:read");
      if (!token) return;
      const data = await (0, tenant_transaction_1.withTenant)(pool, token.tenant_id, (client) =>
        client.query(
          `SELECT id::text,title,body,created_at AS "createdAt",read_at AS "readAt"
           FROM public.crm_notifications WHERE tenant_id=$1::uuid AND recipient_user_id=$2::uuid ORDER BY created_at DESC,id DESC LIMIT 100`,
          [token.tenant_id, token.user_id],
        ),
      );
      response.json({ notifications: data.rows });
    } catch {
      response.status(500).json({ error: "No pudimos cargar las notificaciones." });
    }
  }

  async getAutomationWorkflows(request: Request, response: Response): Promise<void> {
    const pool = this.pool;
    try {
      const token = await bearerToken(pool, request, response, "automations:read");
      if (!token) return;
      const data = await (0, tenant_transaction_1.withTenant)(pool, token.tenant_id, (client) =>
        client.query(
          `SELECT id::text,name,draft_revision AS "draftRevision",published_revision AS "publishedRevision",created_at AS "createdAt",updated_at AS "updatedAt"
           FROM public.automation_workflows WHERE tenant_id=$1::uuid ORDER BY updated_at DESC,id LIMIT 100`,
          [token.tenant_id],
        ),
      );
      response.json({ workflows: data.rows });
    } catch {
      response.status(500).json({ error: "No pudimos cargar las automatizaciones." });
    }
  }

  async getConversationAgents(request: Request, response: Response): Promise<void> {
    const pool = this.pool;
    try {
      const token = await bearerToken(pool, request, response, "agents:read");
      if (!token) return;
      const data = await (0, tenant_transaction_1.withTenant)(pool, token.tenant_id, (client) =>
        client.query(
          `SELECT id::text,name,model,enabled,created_at AS "createdAt",updated_at AS "updatedAt"
           FROM public.conversation_agents WHERE tenant_id=$1::uuid ORDER BY lower(name),id`,
          [token.tenant_id],
        ),
      );
      response.json({ agents: data.rows });
    } catch {
      response.status(500).json({ error: "No pudimos cargar los asistentes." });
    }
  }

  async getDealerProfile(request: Request, response: Response): Promise<void> {
    const pool = this.pool;
    try {
      const token = await bearerToken(pool, request, response, "settings:profile:read");
      if (!token) return;
      const data = await (0, tenant_transaction_1.withTenant)(
        pool,
        token.tenant_id,
        async (client) =>
          (
            await client.query(
              `SELECT t.dealer_id::text AS "dealerId",t.dealer_name AS "dealerName",t.timezone,p.contact_email AS email,p.contact_phone AS phone,
                p.business_address AS address,p.country_region AS "countryCode",p.website,p.currency_code AS currency,p.language_code AS language
           FROM public.tenants t JOIN public.dealer_profile_settings p ON p.tenant_id=t.dealer_id
          WHERE t.dealer_id=$1::uuid AND t.status='active'`,
              [token.tenant_id],
            )
          ).rows[0],
      );
      if (!data) {
        response.status(404).json({ error: "No encontramos el perfil del dealer." });
        return;
      }
      response.json({ profile: data });
    } catch {
      response.status(500).json({ error: "No pudimos cargar el perfil." });
    }
  }

  async getMetaConnection(request: Request, response: Response): Promise<void> {
    const pool = this.pool;
    try {
      const token = await bearerToken(pool, request, response, "meta:connection:read");
      if (!token) return;
      const data = await (0, tenant_transaction_1.withTenant)(pool, token.tenant_id, (client) =>
        client.query(
          `SELECT CASE WHEN EXISTS(SELECT 1 FROM public.meta_messaging_connections m WHERE m.tenant_id=t.dealer_id AND m.health_state='healthy') THEN 'active'
                     WHEN EXISTS(SELECT 1 FROM public.dealer_meta_connection_modes s WHERE s.tenant_id=t.dealer_id AND s.state='simulated') THEN 'simulated' ELSE 'disabled' END AS status,
                (SELECT facebook_page_id FROM public.meta_messaging_connections WHERE tenant_id=t.dealer_id) AS "facebookPageId",
                (SELECT instagram_business_id FROM public.meta_messaging_connections WHERE tenant_id=t.dealer_id) AS "instagramBusinessId",
                EXISTS(SELECT 1 FROM public.meta_messaging_connections WHERE tenant_id=t.dealer_id AND whatsapp_phone_number_id IS NOT NULL) AS "whatsappConnected"
           FROM public.tenants t WHERE t.dealer_id=$1::uuid AND t.status='active'`,
          [token.tenant_id],
        ),
      );
      if (!data.rows[0]) {
        response.status(404).json({ error: "No encontramos el dealer." });
        return;
      }
      response.json({ connection: data.rows[0] });
    } catch {
      response.status(500).json({ error: "No pudimos cargar el estado de Meta." });
    }
  }

  async getMetaCapi(request: Request, response: Response): Promise<void> {
    const pool = this.pool;
    try {
      const token = await bearerToken(pool, request, response, "meta:capi:read");
      if (!token) return;
      const data = await (0, tenant_transaction_1.withTenant)(pool, token.tenant_id, (client) =>
        client.query(
          `SELECT meta_capi_enabled AS enabled,meta_dataset_id IS NOT NULL AS configured,meta_event_name AS "eventName"
           FROM public.tenants WHERE dealer_id=$1::uuid AND status='active'`,
          [token.tenant_id],
        ),
      );
      if (!data.rows[0]) {
        response.status(404).json({ error: "No encontramos el dealer." });
        return;
      }
      response.json({ capi: data.rows[0] });
    } catch {
      response.status(500).json({ error: "No pudimos cargar el estado de Meta CAPI." });
    }
  }

  async getInboundWebhookSettings(request: Request, response: Response): Promise<void> {
    const pool = this.pool;
    try {
      const token = await bearerToken(pool, request, response, "webhooks:read");
      if (!token) return;
      const data = await (0, tenant_transaction_1.withTenant)(pool, token.tenant_id, (client) =>
        client.query(
          `SELECT COALESCE(enabled,false) AS enabled,COALESCE(token_hash IS NOT NULL,false) AS "tokenConfigured",updated_at AS "updatedAt"
           FROM public.crm_inbound_webhook_settings WHERE tenant_id=$1::uuid`,
          [token.tenant_id],
        ),
      );
      response.json({
        settings: data.rows[0] ?? { enabled: false, tokenConfigured: false, updatedAt: null },
        localOnly: true,
      });
    } catch {
      response.status(500).json({ error: "No pudimos cargar el estado del webhook." });
    }
  }
}
export { DELEGABLE_API_SCOPES };
