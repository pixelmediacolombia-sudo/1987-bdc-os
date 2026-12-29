import type { MediaFile } from "@/modules/media/domain/conversation-media";

export type ConversationReplyChannel = "FB" | "IG" | "WhatsApp";

export interface ConversationReplySender {
  send(input: {
    conversationId?: string;
    attachment?: MediaFile;
    tenantId: string;
    contactId: string;
    content: string;
    channel: ConversationReplyChannel;
    clientMessageId: string;
  }): Promise<{ providerMessageId: string; providerAccountId?: string }>;
}
