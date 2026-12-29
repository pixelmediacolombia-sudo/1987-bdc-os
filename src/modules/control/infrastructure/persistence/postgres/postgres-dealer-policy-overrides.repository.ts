import type { Pool } from "pg";
import type { ActiveDealerPolicyOverride } from "@/modules/control/domain/dealer-policy-overrides";

export class PostgresDealerPolicyOverridesRepository {
  constructor(private readonly pool: Pool) {}

  async load(tenantId: string): Promise<ActiveDealerPolicyOverride | undefined> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
      const result = await client.query<{
        version: number;
        base_policy_version: string;
        overrides: ActiveDealerPolicyOverride["overrides"];
      }>(
        `SELECT v.version, v.base_policy_version, v.overrides
           FROM public.dealer_policy_active a
           JOIN public.dealer_policy_versions v ON v.tenant_id = a.tenant_id AND v.id = a.version_id
          WHERE a.tenant_id = $1`,
        [tenantId],
      );
      await client.query("COMMIT");
      const row = result.rows[0];
      return row
        ? {
            version: row.version,
            basePolicyVersion: row.base_policy_version,
            overrides: row.overrides,
          }
        : undefined;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}
