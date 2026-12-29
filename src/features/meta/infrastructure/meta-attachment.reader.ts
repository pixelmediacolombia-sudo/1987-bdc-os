import type { MetaMessagingConnectionPort } from "@/features/meta/application/meta-messaging-connection.port";
import type {
  ConversationAttachment,
  ConversationAttachmentReader,
} from "@/features/contacts/application/conversation-attachment-reader.port";
import { downloadRemoteMedia } from "@/modules/media/infrastructure/secure-media-download";

export class MetaAttachmentReader implements ConversationAttachmentReader {
  constructor(
    private readonly connections: MetaMessagingConnectionPort,
    private readonly allowedHosts: readonly string[],
    private readonly baseUrl = "https://graph.facebook.com",
    private readonly version = "v27.0",
    private readonly request: typeof fetch = fetch,
    private readonly download = downloadRemoteMedia,
  ) {}

  async read(
    tenantId: string,
    accountId: string,
    attachment: ConversationAttachment,
  ): Promise<Buffer> {
    const connection = await this.connections.getForTenant(tenantId);
    if (!connection || connection.healthState !== "healthy")
      throw new Error("Meta media connection unavailable");
    if (attachment.providerMediaId) {
      if (
        connection.whatsappPhoneNumberId !== accountId ||
        !connection.whatsappAccessToken ||
        !connection.grantedScopes.includes("whatsapp_business_messaging")
      )
        throw new Error("WhatsApp media asset unavailable");
      const headers = { authorization: `Bearer ${connection.whatsappAccessToken}` };
      const url = new URL(
        `/${this.version}/${encodeURIComponent(attachment.providerMediaId)}`,
        this.baseUrl,
      );
      url.searchParams.set("phone_number_id", accountId);
      const response = await this.request(url, {
        headers,
        signal: AbortSignal.timeout(20000),
        redirect: "error",
      });
      if (!response.ok) throw new Error("WhatsApp media lookup failed");
      const metadata = (await response.json()) as {
        url?: unknown;
        file_size?: unknown;
        mime_type?: unknown;
      };
      if (
        typeof metadata.url !== "string" ||
        typeof metadata.file_size !== "number" ||
        metadata.file_size > 10 * 1024 * 1024 ||
        typeof metadata.mime_type !== "string" ||
        !/^(image|audio)\//.test(metadata.mime_type)
      )
        throw new Error("WhatsApp media is unsupported or too large");
      return this.download(
        metadata.url,
        ["lookaside.fbsbx.com", ...this.allowedHosts],
        undefined,
        headers,
      );
    }
    if (![connection.pageId, connection.instagramBusinessId].includes(accountId) || !attachment.url)
      throw new Error("Meta media asset unavailable");
    return this.download(attachment.url, this.allowedHosts);
  }
}
