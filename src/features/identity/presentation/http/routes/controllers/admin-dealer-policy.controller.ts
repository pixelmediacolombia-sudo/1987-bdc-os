import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Request, Response } from "express";
import type { Pool, PoolClient } from "pg";
import {
  applyDealerPolicyOverrides,
  normalizeDealerPolicyOverrides,
  normalizeVehicleCategoryKey,
  DealerPolicyValidationError,
  type DealerPolicyOverrides,
} from "@/modules/control/domain/dealer-policy-overrides";
import type { PolicyPack } from "@/modules/memory/domain/hydrated-context";
import {
  activeSession,
  appendAudit,
  auditReference,
  requireAdmin,
  type IdentityUser,
} from "../route-helpers";
import {
  isTenantMember,
  isTenantManager,
} from "@/features/identity/application/tenant-membership.service";

const DEALER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const BASELINE_VERSION = "shared_dealer_v1";

export class AdminDealerPolicyController {
  constructor(
    private readonly pool: Pool,
    private readonly policiesDirectory = path.resolve(process.cwd(), "policies"),
    private readonly allowDealerMembers = false,
  ) {}

  async get(request: Request, response: Response): Promise<void> {
    const dealerId = this.dealerId(request, response);
    if (!dealerId) return;
    const admin = await this.admin(request, response, dealerId, false);
    if (!admin) return;
    const client = await this.pool.connect();
    try {
      await this.beginDealer(client, dealerId);
      const tenant = await this.loadTenant(client, dealerId, false);
      if (!tenant) {
        await client.query("ROLLBACK");
        response.status(404).json({ error: "No encontramos ese dealer." });
        return;
      }
      const baseline = await this.baseline();
      const active = await this.active(client, dealerId);
      const history = await client.query<{
        version: number;
        overrides: DealerPolicyOverrides;
        created_at: string;
        created_by_name: string;
        restored_from_version: number | null;
      }>(
        `SELECT v.version, v.overrides, v.created_at, u.display_name AS created_by_name, v.restored_from_version
           FROM public.dealer_policy_versions v JOIN public.app_users u ON u.id = v.created_by
          WHERE v.tenant_id = $1 ORDER BY v.version DESC LIMIT 30`,
        [dealerId],
      );
      await client.query("COMMIT");
      const currentOverrides = active?.overrides ?? {};
      response.json({
        basePolicyVersion: BASELINE_VERSION,
        currentVersion: active?.version ?? 0,
        currentOverrides,
        baseline: policySummary(baseline),
        effective: policySummary(
          applyDealerPolicyOverrides(baseline, currentOverrides, active?.version),
          currentOverrides.vehicleDownPayments?.other?.map((entry) => entry.name),
          currentOverrides.responseSlaMinutes,
          currentOverrides.bdcAbandonedAfterMinutes,
          currentOverrides.bdcEscalateAfterMinutes,
        ),
        history: history.rows,
        canEdit: !this.allowDealerMembers || (await isTenantManager(this.pool, admin.id, dealerId)),
      });
    } catch {
      await client.query("ROLLBACK").catch(() => undefined);
      response.status(500).json({ error: "No pudimos cargar las políticas del dealer." });
    } finally {
      client.release();
    }
  }

  async preview(request: Request, response: Response): Promise<void> {
    const dealerId = this.dealerId(request, response);
    if (!dealerId) return;
    const admin = await this.admin(request, response, dealerId, true);
    if (!admin) return;
    let overrides: DealerPolicyOverrides;
    let proposed: PolicyPack;
    try {
      overrides = normalizeDealerPolicyOverrides(request.body?.overrides);
      proposed = applyDealerPolicyOverrides(await this.baseline(), overrides);
    } catch (error) {
      response.status(400).json({
        error:
          error instanceof DealerPolicyValidationError
            ? error.message
            : "La política propuesta no es válida.",
      });
      return;
    }
    const client = await this.pool.connect();
    try {
      await this.beginDealer(client, dealerId);
      const tenant = await this.loadTenant(client, dealerId, true);
      if (!tenant) {
        await client.query("ROLLBACK");
        response.status(404).json({ error: "No encontramos ese dealer." });
        return;
      }
      const active = await this.active(client, dealerId);
      const preview = await client.query<{ id: string }>(
        `INSERT INTO public.dealer_policy_previews (tenant_id, actor_user_id, expected_version, overrides)
         VALUES ($1, $2, $3, $4::jsonb) RETURNING id::text`,
        [dealerId, admin.id, active?.version ?? 0, JSON.stringify(overrides)],
      );
      await client.query("COMMIT");
      response.json({
        previewId: preview.rows[0]?.id,
        expectedVersion: active?.version ?? 0,
        baseline: policySummary(await this.baseline()),
        proposed: policySummary(
          proposed,
          overrides.vehicleDownPayments?.other?.map((entry) => entry.name),
          overrides.responseSlaMinutes,
          overrides.bdcAbandonedAfterMinutes,
          overrides.bdcEscalateAfterMinutes,
        ),
        overrides,
      });
    } catch {
      await client.query("ROLLBACK").catch(() => undefined);
      response.status(500).json({ error: "No pudimos preparar la vista previa." });
    } finally {
      client.release();
    }
  }

  async save(request: Request, response: Response): Promise<void> {
    const dealerId = this.dealerId(request, response);
    if (!dealerId) return;
    const admin = await this.admin(request, response, dealerId, true);
    if (!admin) return;
    const previewId = typeof request.body?.previewId === "string" ? request.body.previewId : "";
    if (!DEALER_ID.test(previewId)) {
      response.status(400).json({ error: "Genera una vista previa vigente antes de guardar." });
      return;
    }
    const client = await this.pool.connect();
    try {
      await this.beginDealer(client, dealerId);
      const tenant = await this.loadTenant(client, dealerId, true);
      if (!tenant) {
        await client.query("ROLLBACK");
        response.status(404).json({ error: "No encontramos ese dealer." });
        return;
      }
      const preview = await client.query<{
        expected_version: number;
        overrides: DealerPolicyOverrides;
      }>(
        `SELECT expected_version, overrides FROM public.dealer_policy_previews
          WHERE id = $1 AND tenant_id = $2 AND actor_user_id = $3 AND expires_at > now() FOR UPDATE`,
        [previewId, dealerId, admin.id],
      );
      if (!preview.rows[0]) {
        await client.query("ROLLBACK");
        response
          .status(409)
          .json({ error: "La vista previa venció o ya no está disponible. Vuelve a generarla." });
        return;
      }
      const active = await this.active(client, dealerId);
      const currentVersion = active?.version ?? 0;
      if (preview.rows[0].expected_version !== currentVersion) {
        await client.query("ROLLBACK");
        response.status(409).json({
          error: "La política cambió desde la vista previa. Actualiza y revisa los cambios.",
        });
        return;
      }
      const overrides = normalizeDealerPolicyOverrides(preview.rows[0].overrides);
      const version = currentVersion + 1;
      const effective = policySummary(
        applyDealerPolicyOverrides(await this.baseline(), overrides, version),
        overrides.vehicleDownPayments?.other?.map((entry) => entry.name),
        overrides.responseSlaMinutes,
        overrides.bdcAbandonedAfterMinutes,
        overrides.bdcEscalateAfterMinutes,
      );
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO public.dealer_policy_versions (tenant_id, version, base_policy_version, overrides, created_by)
         VALUES ($1, $2, $3, $4::jsonb, $5) RETURNING id::text`,
        [dealerId, version, BASELINE_VERSION, JSON.stringify(overrides), admin.id],
      );
      await client.query(
        `INSERT INTO public.dealer_policy_active (tenant_id, version_id) VALUES ($1, $2)
         ON CONFLICT (tenant_id) DO UPDATE SET version_id = EXCLUDED.version_id, updated_at = now()`,
        [dealerId, inserted.rows[0]?.id],
      );
      await client.query("DELETE FROM public.dealer_policy_previews WHERE id = $1", [previewId]);
      await appendAudit(client, {
        actor: admin,
        dealerId,
        dealerName: tenant.dealer_name,
        category: "settings",
        action: "dealer.policy.updated",
        summary: `Política del dealer guardada en versión ${version}.`,
        referenceId: auditReference(request),
        entityId: inserted.rows[0]?.id,
      });
      await client.query("COMMIT");
      response.json({ version, overrides, effective });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      if (error instanceof DealerPolicyValidationError) {
        response.status(400).json({ error: error.message });
        return;
      }
      response.status(500).json({ error: "No pudimos guardar las políticas del dealer." });
    } finally {
      client.release();
    }
  }

  private dealerId(request: Request, response: Response): string | undefined {
    const id = request.params.dealerId;
    if (typeof id === "string" && DEALER_ID.test(id)) return id;
    response.status(400).json({ error: "El identificador del dealer no es válido." });
    return undefined;
  }

  private async admin(
    request: Request,
    response: Response,
    dealerId: string,
    write: boolean,
  ): Promise<IdentityUser | undefined> {
    if (!this.allowDealerMembers) {
      try {
        return await requireAdmin(this.pool, request, response);
      } catch {
        response.status(500).json({ error: "No pudimos verificar la sesión." });
        return undefined;
      }
    }
    try {
      const user = await activeSession(this.pool, request);
      if (!user) {
        response.status(401).json({ error: "Inicia sesión para continuar." });
        return undefined;
      }
      if (user.account_type !== "user" || !(await isTenantMember(this.pool, user.id, dealerId))) {
        response
          .status(403)
          .json({ error: "Solo puedes administrar las políticas de un dealer al que perteneces." });
        return undefined;
      }
      if (write && !(await isTenantManager(this.pool, user.id, dealerId))) {
        response
          .status(403)
          .json({ error: "Solo el usuario gestor del dealer puede publicar políticas." });
        return undefined;
      }
      return user;
    } catch {
      response.status(500).json({ error: "No pudimos verificar tu acceso a este dealer." });
      return undefined;
    }
  }

  private async baseline(): Promise<PolicyPack> {
    const policy = JSON.parse(
      await readFile(path.join(this.policiesDirectory, "shared_dealer_v1.json"), "utf8"),
    ) as PolicyPack;
    if (policy.version !== BASELINE_VERSION)
      throw new Error("Shared dealer baseline version mismatch");
    return policy;
  }

  private async beginDealer(client: PoolClient, dealerId: string): Promise<void> {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [dealerId]);
  }

  private async loadTenant(
    client: PoolClient,
    dealerId: string,
    lock: boolean,
  ): Promise<{ dealer_name: string | null } | undefined> {
    const result = await client.query<{ dealer_name: string | null }>(
      `SELECT dealer_name FROM public.tenants WHERE dealer_id = $1 ${lock ? "FOR UPDATE" : ""}`,
      [dealerId],
    );
    return result.rows[0];
  }

  private async active(
    client: PoolClient,
    dealerId: string,
  ): Promise<{ version: number; overrides: DealerPolicyOverrides } | undefined> {
    const result = await client.query<{ version: number; overrides: DealerPolicyOverrides }>(
      `SELECT v.version, v.overrides FROM public.dealer_policy_active a
       JOIN public.dealer_policy_versions v ON v.tenant_id = a.tenant_id AND v.id = a.version_id WHERE a.tenant_id = $1`,
      [dealerId],
    );
    return result.rows[0];
  }
}

function policySummary(
  policy: PolicyPack,
  customNames: string[] = [],
  responseSlaMinutes?: number,
  bdcAbandonedAfterMinutes?: number,
  bdcEscalateAfterMinutes?: number,
) {
  const ranges = policy.sofia?.downPaymentRanges ?? {};
  const range = (key: string) => ({
    min: ranges[key]?.min ?? null,
    target: ranges[key]?.max ?? null,
  });
  return {
    downPayment: {
      min: policy.downPayment.min,
      max: policy.downPayment.max,
      currency: policy.downPayment.currency,
    },
    vehicleDownPayments: {
      sedan: range("sedan"),
      suv: range("suv"),
      truck: range("work truck"),
      other: customNames.map((name) => ({ name, ...range(normalizeVehicleCategoryKey(name)) })),
    },
    quietHours: {
      enabled: policy.quietHours.enabled,
      start: policy.quietHours.start,
      end: policy.quietHours.end,
    },
    commercialQualification: {
      requireBdcReview: policy.commercialQualification?.requireBdcReview ?? true,
    },
    responseSlaMinutes: responseSlaMinutes ?? null,
    bdcAbandonedAfterMinutes: bdcAbandonedAfterMinutes ?? null,
    bdcEscalateAfterMinutes: bdcEscalateAfterMinutes ?? null,
  };
}
