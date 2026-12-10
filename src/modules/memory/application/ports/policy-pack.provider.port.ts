import type { PolicyPack } from "@/modules/memory/domain/hydrated-context";

export interface PolicyPackProviderPort {
  load(policyVersion: string, tenantId?: string): Promise<PolicyPack>;
}
