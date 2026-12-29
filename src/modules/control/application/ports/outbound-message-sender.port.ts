import type { OutboundMessageRegistryEntry } from "@/modules/control/application/ports/outbound-message-registry.port";

export type OutboundMessageChannel =
  "SMS" | "Email" | "WhatsApp" | "IG" | "FB" | "Custom" | "Live_Chat" | "InternalComment";

import type { MediaFile } from "@/modules/media/domain/conversation-media";

export type OutboundMessageRequest = Omit<OutboundMessageRegistryEntry, "providerMessageId"> & {
  conversationId?: string;
  attachment?: MediaFile;
  providerMessageId?: string;
  externalId?: string;
  channel?: OutboundMessageChannel;
};

export type ProviderOutboundMessage = {
  providerAccountId?: string;
  providerMessageId: string;
  providerStatus?: string;
};

export type PreparedOutboundMessage = {
  send: () => Promise<ProviderOutboundMessage>;
  onFailure: (error: unknown) => Promise<void>;
};

export interface OutboundMessageProviderPort {
  prepareSend?(input: OutboundMessageRequest): Promise<PreparedOutboundMessage>;
  send(input: OutboundMessageRequest): Promise<ProviderOutboundMessage>;
}

export class RetryableOutboundMessageError extends Error {
  constructor(
    message: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = "RetryableOutboundMessageError";
  }
}
