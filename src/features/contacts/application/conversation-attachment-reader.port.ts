export type ConversationAttachment = {
  kind: "image" | "audio";
  providerMediaId?: string;
  url?: string;
  mimeType?: string;
  filename?: string;
};

export interface ConversationAttachmentReader {
  read(
    tenantId: string,
    accountId: string,
    attachment: ConversationAttachment,
    context?: { messageId: string; index: number },
  ): Promise<Buffer>;
}
