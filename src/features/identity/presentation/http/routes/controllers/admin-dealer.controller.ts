import express, { type Request, type Response } from "express";
import type { Pool } from "pg";
import { findMetaCapiEnvConfig } from "@/modules/control/infrastructure/meta-capi.config";
import {
  appendAudit,
  auditReference,
  loadAdminDealerDirectory,
  requireAdmin,
  type IdentityRouteOptions,
  type IdentityUser,
} from "../route-helpers";

export class AdminDealerController {
  constructor(
    private readonly pool: Pool,
    private readonly options: IdentityRouteOptions,
  ) {}

  async getAdminDealers(request: Request, response: Response): Promise<void> {
    try {
      if (!(await requireAdmin(this.pool, request, response))) return;
      const dealers = await loadAdminDealerDirectory(this.pool);
      dealers.sort((left, right) => (left.name ?? "").localeCompare(right.name ?? "", "en"));
      response.status(200).json({ dealers });
    } catch {
      response.status(500).json({ error: "No pudimos cargar los dealers." });
    }
  }

  async getAdminDealersByDealerIdMetaConnect(request: Request, response: Response): Promise<void> {
    const dealerId = request.params.dealerId;
    if (
      typeof dealerId !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(dealerId)
    ) {
      response.status(400).json({ error: "El identificador del dealer no es válido." });
      return;
    }
    let admin: IdentityUser | undefined;
    try {
      admin = await requireAdmin(this.pool, request, response);
    } catch {
      response.status(500).json({ error: "No pudimos verificar la sesión." });
      return;
    }
    if (!admin) return;
    if (!this.options.metaOAuthStart) {
      response.status(503).json({ error: "La conexión Meta todavía no está configurada." });
      return;
    }
    try {
      const client = await this.pool.connect();
      let dealerExists = false;
      try {
        await client.query("BEGIN");
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [dealerId]);
        const dealer = await client.query(
          "SELECT 1 FROM public.tenants WHERE dealer_id = $1 LIMIT 1",
          [dealerId],
        );
        dealerExists = Boolean(dealer.rowCount);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
      if (!dealerExists) {
        response.status(404).json({ error: "No encontramos ese dealer." });
        return;
      }
      response.redirect(302, this.options.metaOAuthStart(dealerId));
    } catch {
      response.status(503).json({ error: "No pudimos iniciar la conexión con Meta." });
    }
  }

  async setAdminDealersByDealerIdMetaState(request: Request, response: Response): Promise<void> {
    const dealerId = request.params.dealerId;
    if (
      typeof dealerId !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(dealerId)
    ) {
      response.status(400).json({ error: "El identificador del dealer no es válido." });
      return;
    }
    let admin: IdentityUser | undefined;
    try {
      admin = await requireAdmin(this.pool, request, response);
    } catch {
      response.status(500).json({ error: "No pudimos verificar la sesión." });
      return;
    }
    if (!admin) return;
    const state = (request.body as Record<string, unknown> | undefined)?.state;
    if (state !== "simulated" && state !== "disabled") {
      response.status(400).json({
        error: "Elige simulada o desactivada. La conexión activa se confirma mediante OAuth.",
      });
      return;
    }
    if (state === "simulated" && !this.options.metaSimulatorEnabled) {
      response
        .status(409)
        .json({ error: "El simulador local de Meta está desactivado en este entorno." });
      return;
    }
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [dealerId]);
      const dealer = await client.query<{ dealer_name: string }>(
        "SELECT dealer_name FROM public.tenants WHERE dealer_id=$1::uuid AND status='active' LIMIT 1",
        [dealerId],
      );
      if (!dealer.rows[0]) {
        await client.query("ROLLBACK");
        response.status(404).json({ error: "No encontramos ese dealer activo." });
        return;
      }
      await client.query("DELETE FROM public.meta_messaging_connections WHERE tenant_id=$1::uuid", [
        dealerId,
      ]);
      await client.query(
        "UPDATE public.tenants SET facebook_page_id=NULL WHERE dealer_id=$1::uuid",
        [dealerId],
      );
      await client.query(
        "INSERT INTO public.dealer_meta_connection_modes (tenant_id,state,updated_by,updated_at) VALUES ($1::uuid,$2,$3,now()) ON CONFLICT (tenant_id) DO UPDATE SET state=EXCLUDED.state,updated_by=EXCLUDED.updated_by,updated_at=now()",
        [dealerId, state, admin.id],
      );
      await appendAudit(client, {
        actor: admin,
        dealerId,
        dealerName: dealer.rows[0].dealer_name,
        category: "settings",
        action: state === "simulated" ? "meta.connection_simulated" : "meta.connection_disabled",
        summary:
          state === "simulated"
            ? "Se activó el modo simulado Meta para el dealer; no se guardaron credenciales."
            : "Se desactivó la conexión Meta en HGS CRM y se borraron las credenciales locales del dealer.",
        referenceId: auditReference(request),
      });
      await client.query("COMMIT");
      response.json({ state, connectionState: state });
    } catch {
      await client.query("ROLLBACK").catch(() => undefined);
      response.status(500).json({ error: "No pudimos guardar el estado Meta para este dealer." });
    } finally {
      client.release();
    }
  }

  async getAdminDealersByDealerIdConfiguration(
    request: Request,
    response: Response,
  ): Promise<void> {
    const dealerId = request.params.dealerId;
    if (
      typeof dealerId !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(dealerId)
    ) {
      response.status(400).json({ error: "El identificador del dealer no es válido." });
      return;
    }
    try {
      if (!(await requireAdmin(this.pool, request, response))) return;
      const client = await this.pool.connect();
      let dealer:
        | {
            id: string;
            name: string | null;
            status: string;
            timezone: string | null;
            policy_version: string | null;
            financial_policy: Record<string, unknown> | null;
            sofia_enabled: boolean;
            qualification_flow_enabled: boolean;
            qualification_signal_enabled: boolean;
            meta_dataset_id: string | null;
            has_meta_access_token: boolean;
            meta_event_name: string | null;
            meta_capi_enabled: boolean;
            has_meta_test_event_code: boolean;
            facebook_page_id: string | null;
            conversational_ai_shadow_enabled: boolean;
            conversational_ai_send_enabled: boolean;
          }
        | undefined;
      let lastCapiEvent: { status: string; created_at: Date } | undefined;
      let metaConnectionMode: "simulated" | "disabled" | undefined;
      let metaMessaging:
        | {
            health_state: "healthy" | "degraded" | "revoked" | "unknown";
            facebook_page_id: string | null;
            instagram_business_id: string | null;
            whatsapp_phone_number_id: string | null;
            page_credential_configured: boolean;
            whatsapp_credential_configured: boolean;
            granted_scopes: string[];
            connected_at: Date;
            updated_at: Date;
          }
        | undefined;
      try {
        await client.query("BEGIN");
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [dealerId]);
        const dealerResult = await client.query<NonNullable<typeof dealer>>(
          `SELECT dealer_id::text AS id, dealer_name AS name, status, timezone, policy_version, financial_policy,
                  sofia_enabled, qualification_flow_enabled, qualification_signal_enabled,
                  meta_dataset_id, (encrypted_meta_access_token IS NOT NULL AND length(encrypted_meta_access_token) > 0) AS has_meta_access_token,
                  meta_event_name, meta_capi_enabled, (meta_test_event_code IS NOT NULL AND length(meta_test_event_code) > 0) AS has_meta_test_event_code,
                  facebook_page_id, conversational_ai_shadow_enabled, conversational_ai_send_enabled
             FROM public.tenants WHERE dealer_id = $1 LIMIT 1`,
          [dealerId],
        );
        dealer = dealerResult.rows[0];
        if (dealer) {
          const capiResult = await client.query(
            "SELECT status, created_at FROM public.capi_events WHERE dealer_id = $1 ORDER BY created_at DESC LIMIT 1",
            [dealerId],
          );
          lastCapiEvent = capiResult.rows[0];
          const messagingResult = await client.query<NonNullable<typeof metaMessaging>>(
            `SELECT health_state,facebook_page_id,instagram_business_id,whatsapp_phone_number_id,granted_scopes,connected_at,updated_at,
             COALESCE(length(encrypted_page_access_token)>0,false) AS page_credential_configured, COALESCE(length(encrypted_whatsapp_access_token)>0,false) AS whatsapp_credential_configured
             FROM public.meta_messaging_connections WHERE tenant_id=$1::uuid LIMIT 1`,
            [dealerId],
          );
          metaMessaging = messagingResult.rows[0];
          const modeResult = await client.query<{ state: "simulated" | "disabled" }>(
            "SELECT state FROM public.dealer_meta_connection_modes WHERE tenant_id=$1::uuid LIMIT 1",
            [dealerId],
          );
          metaConnectionMode = modeResult.rows[0]?.state;
        }
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
      if (!dealer) {
        response.status(404).json({ error: "No encontramos ese dealer." });
        return;
      }

      const envMeta = findMetaCapiEnvConfig(dealer.id, this.options.metaCapiDealers ?? []);
      const metaHasDealerCredential = dealer.has_meta_access_token;
      const metaCredentialSource = metaHasDealerCredential
        ? "dealer"
        : envMeta
          ? "environment"
          : "none";
      const financialPolicy =
        dealer.financial_policy && typeof dealer.financial_policy === "object"
          ? dealer.financial_policy
          : {};
      response.status(200).json({
        dealer: {
          id: dealer.id,
          name: dealer.name,
          status: dealer.status,
          timezone: dealer.timezone,
        },
        policy: {
          version: dealer.policy_version,
          financialPolicyKeys: Object.keys(financialPolicy).slice(0, 30),
        },
        flags: {
          sofiaEnabled: dealer.sofia_enabled,
          qualificationFlowEnabled: dealer.qualification_flow_enabled,
          qualificationSignalEnabled: dealer.qualification_signal_enabled,
          metaCapiEnabled: dealer.meta_capi_enabled,
          conversationAiShadowEnabled: dealer.conversational_ai_shadow_enabled,
          conversationAiSendEnabled: dealer.conversational_ai_send_enabled,
          facebookPageConfigured: Boolean(dealer.facebook_page_id),
        },
        integrations: {
          metaCapi: {
            enabled: dealer.meta_capi_enabled,
            status: !dealer.meta_capi_enabled
              ? "disabled"
              : metaCredentialSource === "none"
                ? "incomplete"
                : "configured",
            credentialSource: metaCredentialSource,
            hasCredential: metaCredentialSource !== "none",
            datasetId: dealer.meta_dataset_id ?? envMeta?.datasetId ?? null,
            eventName: dealer.meta_event_name ?? this.options.metaCapiEventName ?? "LeadSubmitted",
            testEventCodeConfigured: dealer.has_meta_test_event_code,
            lastEventStatus: lastCapiEvent?.status ?? null,
            lastEventAt: lastCapiEvent?.created_at ?? null,
          },
          metaMessaging: {
            pageCredentialConfigured: metaMessaging?.page_credential_configured ?? false,
            whatsappCredentialConfigured: metaMessaging?.whatsapp_credential_configured ?? false,
            oauthConfigured: Boolean(this.options.metaOAuthConfigured),
            simulatorEnabled: Boolean(this.options.metaSimulatorEnabled),
            connectionState:
              metaMessaging?.health_state === "healthy"
                ? "active"
                : (metaConnectionMode ?? "disabled"),
            status: metaMessaging?.health_state ?? "not_connected",
            pageId: metaMessaging?.facebook_page_id ?? null,
            instagramBusinessId: metaMessaging?.instagram_business_id ?? null,
            whatsappPhoneNumberId: metaMessaging?.whatsapp_phone_number_id ?? null,
            grantedScopes: metaMessaging?.granted_scopes ?? [],
            connectedAt: metaMessaging?.connected_at ?? null,
            updatedAt: metaMessaging?.updated_at ?? null,
          },
        },
      });
    } catch {
      if (!response.headersSent)
        response.status(500).json({ error: "No pudimos cargar la configuración del dealer." });
    }
  }
}
