export type MessageDirection = "inbound" | "outbound";
export type MessageSenderType = "agent" | "client" | "staff";
import type { SofiaPolicy } from "@/modules/decisions/domain/sofia-conversation";

export type TenantFeatureFlags = {
  sofiaEnabled: boolean;
  qualificationFlowEnabled: boolean;
  qualificationSignalEnabled: boolean;
  conversationalAiShadowEnabled?: boolean;
  conversationalAiSendEnabled?: boolean;
};

export type PolicyPack = {
  version: string;
  commercialQualification?: { requireBdcReview: boolean };
  downPayment: {
    min: number | null;
    max: number | null;
    currency: string;
  };
  quietHours: {
    enabled: boolean;
    start: string | null;
    end: string | null;
  };
  humanHandoff: {
    enabled: boolean;
    triggers: string[];
  };
  financialBoundaries?: {
    disclaimer?: {
      code: string;
      text: string;
    };
  };
  sofia?: SofiaPolicy;
  [key: string]: unknown;
};

export interface HydratedContext {
  tenant: {
    id: string;
    dealerName?: string;
    financialPolicy?: Record<string, unknown>;
    facebookPageId?: string;
    timezone: string;
    policyVersion: string;
    status: string;
    flags: TenantFeatureFlags;
    policies: PolicyPack;
  };
  contact: {
    id: string;
    providerContactId: string;
    preferredLanguage: string;
    consentState: string;
  };
  conversation: {
    id: string;
    channel: string;
    state: string;
    assistanceMode?: "assisted" | "human";
  };
  transcript: Array<{
    direction: MessageDirection;
    senderType: MessageSenderType;
    content: string;
    createdAt: Date;
  }>;
  activeFacts: Record<string, string>;
  objectivesLedger: Array<{
    objectiveType: string;
    asked: boolean;
    answered: boolean;
    skipped: boolean;
  }>;
}

export class HydrationNotFoundError extends Error {
  constructor(resource: "tenant" | "contact" | "conversation", id: string) {
    super(`Cannot hydrate ${resource} ${id}: record not found`);
    this.name = "HydrationNotFoundError";
  }
}
