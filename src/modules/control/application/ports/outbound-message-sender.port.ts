import type { OutboundMessageRegistryEntry } from "@/modules/control/application/ports/outbound-message-registry.port";

export type OutboundMessageChannel = "SMS" | "Email" | "WhatsApp" | "IG" | "FB" | "Custom" | "Live_Chat" | "InternalComment";

export type OutboundMessageRequest = Omit<OutboundMessageRegistryEntry, "providerMessageId"> & {
  providerMessageId?: string;
  externalId?: string;
  channel?: OutboundMessageChannel;
};

export type ProviderOutboundMessage = {
  providerMessageId: string;
  providerStatus?: string;
};

export interface OutboundMessageProviderPort {
  send(input: OutboundMessageRequest): Promise<ProviderOutboundMessage>;
}

export class RetryableOutboundMessageError extends Error {
  constructor(message: string, readonly retryAfterSeconds?: number) {
    super(message);
    this.name = "RetryableOutboundMessageError";
  }
}
