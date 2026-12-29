import { readFile } from "node:fs/promises";
import path from "node:path";
import type { PolicyPackProviderPort } from "@/modules/memory/application/ports/policy-pack.provider.port";
import type { PolicyPack } from "@/modules/memory/domain/hydrated-context";
import { applyDealerPolicyOverrides } from "@/modules/control/domain/dealer-policy-overrides";
import type { PostgresDealerPolicyOverridesRepository } from "@/modules/control/infrastructure/persistence/postgres/postgres-dealer-policy-overrides.repository";

const SHARED_POLICY_VERSION = "shared_dealer_v1";
const SHARED_POLICY_FILE = "shared_dealer_v1.json";

export class LocalPolicyPackProvider implements PolicyPackProviderPort {
  constructor(
    private readonly policiesDirectory = path.resolve(process.cwd(), "policies"),
    private readonly dealerOverrides?: PostgresDealerPolicyOverridesRepository,
  ) {}

  async load(policyVersion: string, tenantId?: string): Promise<PolicyPack> {
    // Legacy tenant version labels resolve to the shared neutral baseline;
    // active per-dealer rules are applied below when present.
    void policyVersion;
    const policy = JSON.parse(
      await readFile(path.join(this.policiesDirectory, SHARED_POLICY_FILE), "utf8"),
    ) as Partial<PolicyPack>;
    if (policy.version !== SHARED_POLICY_VERSION)
      throw new Error(`Policy pack ${SHARED_POLICY_FILE} has an unexpected version`);
    const baseline = policy as PolicyPack;
    if (!tenantId || !this.dealerOverrides) return baseline;
    const active = await this.dealerOverrides.load(tenantId);
    return active
      ? applyDealerPolicyOverrides(baseline, active.overrides, active.version)
      : baseline;
  }
}
