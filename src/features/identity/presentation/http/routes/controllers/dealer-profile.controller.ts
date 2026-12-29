import express from "express";
import type { Pool } from "pg";
import { activeSession, appendAudit, auditReference, type IdentityUser } from "../route-helpers";
import { isTenantMember } from "@/features/identity/application/tenant-membership.service";
import { withTenant } from "@/features/identity/infrastructure/persistence/postgres/tenant-transaction";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CURRENCIES = /^(?:[A-Z]{3})$/;
type ProfileRow = {
  dealerId: string;
  dealerName: string;
  email: string;
  phone: string;
  address: string;
  countryCode: string;
  website: string;
  timezone: string;
  currency: string;
  language: "es" | "en";
  metaConnected: boolean;
  metaConnectionStatus: "active" | "simulated" | "disabled";
};

async function dealerUser(
  pool: Pool,
  request: express.Request,
  response: express.Response,
): Promise<IdentityUser | undefined> {
  const user = await activeSession(pool, request);
  if (!user) {
    response.status(401).json({ error: "Inicia sesión para continuar." });
    return;
  }
  if (user.account_type !== "user") {
    response
      .status(403)
      .json({ error: "Esta configuración se administra desde la cuenta del dealer." });
    return;
  }
  return user;
}

function sendError(response: express.Response, error: unknown, fallback: string): void {
  const cause = error as Error & { status?: number };
  if (!response.headersSent)
    response.status(cause.status ?? 500).json({ error: cause.message || fallback });
}

function clean(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim();
  return normalized.length <= max ? normalized : undefined;
}

export class DealerProfileController {
  constructor(
    private readonly pool: Pool,
    private readonly metaOauthConfigured = false,
  ) {}

  async getPreferences(request: express.Request, response: express.Response): Promise<void> {
    try {
      const user = await dealerUser(this.pool, request, response);
      if (!user) return;
      const dealerId = typeof request.query.dealerId === "string" ? request.query.dealerId : "";
      if (!UUID.test(dealerId) || Object.keys(request.query).some((key) => key !== "dealerId")) {
        response.status(400).json({ error: "Indica un dealer válido." });
        return;
      }
      if (!(await isTenantMember(this.pool, user.id, dealerId))) {
        response.status(403).json({ error: "No tienes acceso a este dealer." });
        return;
      }
      const preferences = await withTenant(
        this.pool,
        dealerId,
        async (client) =>
          (
            await client.query<{
              dealerId: string;
              timezone: string;
              currency: string;
              language: "es" | "en";
            }>(
              `SELECT t.dealer_id::text AS "dealerId",t.timezone,COALESCE(p.currency_code,'USD') AS currency,
              COALESCE(p.language_code,'es') AS language
            FROM public.tenants t LEFT JOIN public.dealer_profile_settings p ON p.tenant_id=t.dealer_id
           WHERE t.dealer_id=$1::uuid AND t.status='active'`,
              [dealerId],
            )
          ).rows[0],
      );
      if (!preferences) {
        response
          .status(404)
          .json({ error: "No encontramos las preferencias de este dealer activo." });
        return;
      }
      response.json({ preferences });
    } catch {
      response.status(500).json({ error: "No pudimos cargar las preferencias regionales." });
    }
  }

  async get(request: express.Request, response: express.Response): Promise<void> {
    const { pool, metaOauthConfigured } = this;
    try {
      const user = await dealerUser(pool, request, response);
      if (!user) return;
      const dealerId = typeof request.query.dealerId === "string" ? request.query.dealerId : "";
      if (!UUID.test(dealerId) || !(await isTenantMember(pool, user.id, dealerId))) {
        response.status(403).json({ error: "No tienes acceso a este dealer." });
        return;
      }
      const profile = await withTenant(pool, dealerId, async (client) => {
        await client.query(
          "INSERT INTO public.dealer_profile_settings (tenant_id) VALUES ($1::uuid) ON CONFLICT (tenant_id) DO NOTHING",
          [dealerId],
        );
        const result = await client.query<ProfileRow>(
          `SELECT t.dealer_id::text AS "dealerId",t.dealer_name AS "dealerName",p.contact_email AS email,
                  p.contact_phone AS phone,p.business_address AS address,p.country_region AS "countryCode",p.website,
                  t.timezone,p.currency_code AS currency,p.language_code AS language,
                  EXISTS(SELECT 1 FROM public.meta_messaging_connections m WHERE m.tenant_id=t.dealer_id) AS "metaConnected",
                  CASE WHEN EXISTS(SELECT 1 FROM public.meta_messaging_connections m WHERE m.tenant_id=t.dealer_id AND m.health_state='healthy') THEN 'active'
                       WHEN EXISTS(SELECT 1 FROM public.dealer_meta_connection_modes m WHERE m.tenant_id=t.dealer_id AND m.state='simulated') THEN 'simulated'
                       ELSE 'disabled' END AS "metaConnectionStatus"
             FROM public.tenants t JOIN public.dealer_profile_settings p ON p.tenant_id=t.dealer_id
            WHERE t.dealer_id=$1::uuid AND t.status='active'`,
          [dealerId],
        );
        return result.rows[0];
      });
      if (!profile) {
        response.status(404).json({ error: "No encontramos la configuración de este dealer." });
        return;
      }
      response.json({ profile: { ...profile, metaOauthConfigured } });
    } catch (error) {
      sendError(response, error, "No pudimos cargar la configuración del dealer.");
    }
  }

  async update(request: express.Request, response: express.Response): Promise<void> {
    const { pool, metaOauthConfigured } = this;
    try {
      const user = await dealerUser(pool, request, response);
      if (!user) return;
      const dealerId = typeof request.query.dealerId === "string" ? request.query.dealerId : "";
      if (!UUID.test(dealerId) || !(await isTenantMember(pool, user.id, dealerId))) {
        response.status(403).json({ error: "No tienes acceso a este dealer." });
        return;
      }
      const body = request.body as Record<string, unknown>;
      const email = clean(body.email, 254);
      const phone = clean(body.phone, 40);
      const address = clean(body.address, 240);
      const countryCode = clean(body.countryCode, 80);
      const website = clean(body.website, 240);
      const timezone = clean(body.timezone, 64);
      const currency = clean(body.currency, 3);
      const language = body.language;
      if (
        email === undefined ||
        phone === undefined ||
        address === undefined ||
        countryCode === undefined ||
        website === undefined ||
        timezone === undefined ||
        currency === undefined ||
        language === undefined
      ) {
        response.status(400).json({ error: "Revisa los límites y formatos de los campos." });
        return;
      }
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        response.status(400).json({ error: "Indica un correo de contacto válido." });
        return;
      }
      if (!CURRENCIES.test(currency)) {
        response.status(400).json({ error: "Elige un código de moneda ISO 4217 válido." });
        return;
      }
      if (language !== "es" && language !== "en") {
        response.status(400).json({ error: "Elige español o inglés." });
        return;
      }
      if (!timezone) {
        response.status(400).json({ error: "Indica una zona horaria." });
        return;
      }
      try {
        new Intl.DateTimeFormat("en-US", { timeZone: timezone }).format();
      } catch {
        response.status(400).json({ error: "Indica una zona horaria IANA válida." });
        return;
      }
      if (website) {
        try {
          const url = new URL(website);
          if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
            throw new Error();
        } catch {
          response.status(400).json({ error: "Indica una dirección web válida con http o https." });
          return;
        }
      }
      try {
        new Intl.NumberFormat("en-US", { style: "currency", currency }).format(0);
      } catch {
        response
          .status(400)
          .json({ error: "El código de moneda no está reconocido por el formato regional." });
        return;
      }

      const profile = await withTenant(pool, dealerId, async (client) => {
        await client.query(
          "INSERT INTO public.dealer_profile_settings (tenant_id) VALUES ($1::uuid) ON CONFLICT (tenant_id) DO NOTHING",
          [dealerId],
        );
        await client.query(
          `UPDATE public.dealer_profile_settings SET contact_email=$2,contact_phone=$3,business_address=$4,country_region=$5,
                  website=$6,currency_code=$7,language_code=$8,updated_at=now() WHERE tenant_id=$1::uuid`,
          [dealerId, email, phone, address, countryCode, website, currency, language],
        );
        await client.query("UPDATE public.tenants SET timezone=$2 WHERE dealer_id=$1::uuid", [
          dealerId,
          timezone,
        ]);
        const tenant = await client.query<{ dealer_name: string }>(
          "SELECT dealer_name FROM public.tenants WHERE dealer_id=$1::uuid",
          [dealerId],
        );
        await appendAudit(client, {
          actor: user,
          dealerId,
          dealerName: tenant.rows[0]?.dealer_name,
          category: "settings",
          action: "dealer.profile_updated",
          summary: "Se actualizaron las preferencias comerciales y regionales del dealer.",
          referenceId: auditReference(request),
        });
        const result = await client.query<ProfileRow>(
          `SELECT t.dealer_id::text AS "dealerId",t.dealer_name AS "dealerName",p.contact_email AS email,
                  p.contact_phone AS phone,p.business_address AS address,p.country_region AS "countryCode",p.website,
                  t.timezone,p.currency_code AS currency,p.language_code AS language,
                  EXISTS(SELECT 1 FROM public.meta_messaging_connections m WHERE m.tenant_id=t.dealer_id) AS "metaConnected",
                  CASE WHEN EXISTS(SELECT 1 FROM public.meta_messaging_connections m WHERE m.tenant_id=t.dealer_id AND m.health_state='healthy') THEN 'active'
                       WHEN EXISTS(SELECT 1 FROM public.dealer_meta_connection_modes m WHERE m.tenant_id=t.dealer_id AND m.state='simulated') THEN 'simulated'
                       ELSE 'disabled' END AS "metaConnectionStatus"
             FROM public.tenants t JOIN public.dealer_profile_settings p ON p.tenant_id=t.dealer_id
            WHERE t.dealer_id=$1::uuid AND t.status='active'`,
          [dealerId],
        );
        return result.rows[0];
      });
      if (!profile) {
        response.status(404).json({ error: "No encontramos la configuración de este dealer." });
        return;
      }
      response.json({ profile: { ...profile, metaOauthConfigured } });
    } catch (error) {
      sendError(response, error, "No pudimos guardar la configuración del dealer.");
    }
  }
}
