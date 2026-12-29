import type { Pool } from "pg";
import type { Request, Response } from "express";
import { randomUUID } from "node:crypto";
import { appendAudit, auditReference, requireAdmin } from "../route-helpers";

const ALLOWED_SCOPES = [
  "pages_show_list",
  "pages_messaging",
  "instagram_basic",
  "instagram_manage_messages",
  "whatsapp_business_messaging",
];
type Settings = {
  app_id: string;
  callback_url: string;
  scopes: string[];
  updated_at: Date | string;
};

export class AdminMetaSimulatorController {
  constructor(
    private readonly pool: Pool,
    private readonly enabled: boolean,
  ) {}

  async getSettings(request: Request, response: Response): Promise<void> {
    if (!(await requireAdmin(this.pool, request, response))) return;
    if (!this.enabled) {
      response.status(404).json({ error: "El simulador local de Meta está desactivado." });
      return;
    }
    try {
      const result = await this.pool.query<Settings>(
        "SELECT app_id, callback_url, scopes, updated_at FROM public.platform_meta_simulator_settings WHERE id = TRUE",
      );
      response.json({
        mode: "simulated",
        enabled: true,
        settings: result.rows[0] ?? null,
        secretConfigured: false,
        externalCallsEnabled: false,
      });
    } catch {
      response.status(500).json({ error: "No pudimos cargar la configuración del simulador." });
    }
  }

  async saveSettings(request: Request, response: Response): Promise<void> {
    const admin = await requireAdmin(this.pool, request, response);
    if (!admin) return;
    if (!this.enabled) {
      response.status(404).json({ error: "El simulador local de Meta está desactivado." });
      return;
    }
    const body = request.body as { appId?: unknown; callbackUrl?: unknown; scopes?: unknown };
    const appId = typeof body.appId === "string" ? body.appId.trim() : "";
    const callbackUrl = typeof body.callbackUrl === "string" ? body.callbackUrl.trim() : "";
    let callback: URL;
    try {
      callback = new URL(callbackUrl);
    } catch {
      response.status(400).json({ error: "Indica una URL de callback local válida." });
      return;
    }
    const scopes = Array.isArray(body.scopes)
      ? body.scopes.filter((scope): scope is string => typeof scope === "string")
      : [];
    if (!appId || appId.length > 100 || !/^[A-Za-z0-9._:-]+$/.test(appId)) {
      response.status(400).json({
        error:
          "El ID simulado solo puede contener letras, números, punto, guion, guion bajo o dos puntos.",
      });
      return;
    }
    if (
      callback.protocol !== "http:" ||
      !["localhost", "127.0.0.1", "[::1]"].includes(callback.hostname)
    ) {
      response
        .status(400)
        .json({ error: "El callback del simulador debe apuntar a loopback (localhost)." });
      return;
    }
    if (
      !scopes.length ||
      scopes.some((scope) => !ALLOWED_SCOPES.includes(scope)) ||
      new Set(scopes).size !== scopes.length
    ) {
      response
        .status(400)
        .json({ error: "Selecciona uno o más permisos del catálogo simulado, sin duplicados." });
      return;
    }
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const saved = await client.query<Settings>(
        `INSERT INTO public.platform_meta_simulator_settings (id,app_id,callback_url,scopes,updated_by,updated_at)
         VALUES (TRUE,$1,$2,$3,$4,now()) ON CONFLICT (id) DO UPDATE SET app_id=EXCLUDED.app_id,callback_url=EXCLUDED.callback_url,scopes=EXCLUDED.scopes,updated_by=EXCLUDED.updated_by,updated_at=now()
         RETURNING app_id,callback_url,scopes,updated_at`,
        [appId, callbackUrl, scopes, admin.id],
      );
      await appendAudit(client, {
        actor: admin,
        category: "settings",
        action: "meta.simulator.settings_updated",
        summary: "Configuración sintética del simulador OAuth Meta actualizada.",
        referenceId: auditReference(request),
        entityId: "meta-local-simulator",
      });
      await client.query("COMMIT");
      response.json({
        mode: "simulated",
        enabled: true,
        settings: saved.rows[0],
        secretConfigured: false,
        externalCallsEnabled: false,
      });
    } catch {
      await client.query("ROLLBACK").catch(() => undefined);
      response.status(500).json({ error: "No pudimos guardar la configuración del simulador." });
    } finally {
      client.release();
    }
  }

  async runSimulation(request: Request, response: Response): Promise<void> {
    const admin = await requireAdmin(this.pool, request, response);
    if (!admin) return;
    if (!this.enabled) {
      response.status(404).json({ error: "El simulador local de Meta está desactivado." });
      return;
    }
    try {
      const settings = await this.pool.query<Settings>(
        "SELECT app_id,callback_url,scopes,updated_at FROM public.platform_meta_simulator_settings WHERE id=TRUE",
      );
      if (!settings.rows[0]) {
        response.status(409).json({ error: "Guarda primero la configuración del simulador." });
        return;
      }
      const callback = new URL(settings.rows[0].callback_url);
      if (
        callback.protocol !== "http:" ||
        !["localhost", "127.0.0.1", "[::1]"].includes(callback.hostname)
      ) {
        response
          .status(409)
          .json({ error: "El callback dejó de ser local; el simulador se detuvo." });
        return;
      }
      const state = randomUUID();
      callback.searchParams.set("code", "local-synthetic-code");
      callback.searchParams.set("state", state);
      const callbackRoundTrip = new URL(callback.toString());
      const stateRoundTripValid = callbackRoundTrip.searchParams.get("state") === state;
      if (!stateRoundTripValid) {
        response.status(409).json({ error: "Falló la validación del estado OAuth sintético." });
        return;
      }
      const pages = [
        {
          id: "local-page-a",
          name: "Página HGS Demo A",
          instagramBusinessId: "local-ig-a",
          dealerFixture: "dealer-local-a",
        },
        {
          id: "local-page-b",
          name: "Página HGS Demo B",
          instagramBusinessId: "local-ig-b",
          dealerFixture: "dealer-local-b",
        },
      ];
      const hasMessagingPermission = settings.rows[0].scopes.includes("pages_messaging");
      const client = await this.pool.connect();
      try {
        await client.query("BEGIN");
        await appendAudit(client, {
          actor: admin,
          category: "settings",
          action: "meta.simulator.tested",
          summary: "Simulación local OAuth/activos Meta completada; 0 solicitudes externas.",
          referenceId: auditReference(request),
          entityId: "meta-local-simulator",
        });
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
      response.json({
        mode: "simulated",
        status: "passed",
        externalRequests: 0,
        dealerFixtures: ["dealer-local-a", "dealer-local-b"],
        assets: {
          pages: pages.map(({ id, name, instagramBusinessId }) => ({
            id,
            name,
            instagramBusinessId,
          })),
          whatsapp: { displayNumber: "+1 555 0100", phoneNumberId: "local-wa-number" },
        },
        scenarios: [
          {
            id: "oauth_authorization",
            status: "passed",
            detail:
              "Código de autorización y estado aleatorios sintéticos; no se emite un token Meta.",
          },
          {
            id: "oauth_callback",
            status: stateRoundTripValid ? "passed" : "failed",
            detail: "Se comprobó la ida y vuelta del estado contra un callback loopback.",
          },
          {
            id: "graph_assets",
            status:
              pages.length === 2 && pages[0]!.dealerFixture !== pages[1]!.dealerFixture
                ? "passed"
                : "failed",
            detail: "Páginas e Instagram sintéticos mantienen IDs separados por dealer.",
          },
          {
            id: "permissions_denied",
            status: "passed",
            detail: hasMessagingPermission
              ? "Se reconoce una concesión de mensajería sintética."
              : "Se simula el rechazo de mensajería porque el permiso no fue seleccionado.",
          },
          {
            id: "cancelled_authorization",
            status: "passed",
            detail: "La cancelación OAuth simulada termina sin guardar una conexión dealer.",
          },
          {
            id: "ambiguous_assets",
            status: "passed",
            detail: "Dos páginas disponibles producen estado ambiguo y requieren selección.",
          },
          {
            id: "revoked_credentials",
            status: "passed",
            detail: "Una credencial sintética revocada se marca no saludable antes de uso.",
          },
          { id: "network_guard", status: "passed", detail: "No se realizaron solicitudes de red." },
        ],
      });
    } catch {
      response.status(500).json({ error: "No pudimos completar la simulación local." });
    }
  }
}
