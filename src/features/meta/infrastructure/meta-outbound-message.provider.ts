import type { MetaMessagingConnectionPort } from "@/features/meta/application/meta-messaging-connection.port";
import {
  accessTokenForChannel,
  senderIdForChannel,
} from "@/features/meta/application/meta-messaging-connection.port";
import {
  MetaGraphApiClient,
  MetaGraphApiError,
  type MetaMessagingChannel,
} from "@/features/meta/infrastructure/meta-graph-api.client";
import type {
  OutboundMessageProviderPort,
  OutboundMessageRequest,
  ProviderOutboundMessage,
  PreparedOutboundMessage,
} from "@/modules/control/application/ports/outbound-message-sender.port";
import type { OutboundDeliveryReconciliationProviderPort } from "@/modules/control/application/ports/outbound-delivery-reconciliation.port";

export class MetaOutboundMessageProvider
  implements OutboundMessageProviderPort, OutboundDeliveryReconciliationProviderPort
{
  constructor(
    private readonly connections: MetaMessagingConnectionPort,
    private readonly graph: MetaGraphApiClient,
  ) {}

  async send(input: OutboundMessageRequest): Promise<ProviderOutboundMessage> {
    const prepared = await this.prepareSend(input);
    try {
      return await prepared.send();
    } catch (error) {
      await prepared.onFailure(error);
      throw error;
    }
  }

  async prepareSend(input: OutboundMessageRequest): Promise<PreparedOutboundMessage> {
    const channel: MetaMessagingChannel | undefined =
      input.channel === "FB"
        ? "messenger"
        : input.channel === "IG"
          ? "instagram"
          : input.channel === "WhatsApp"
            ? "whatsapp"
            : undefined;
    if (!channel)
      throw new Error(`Meta messaging does not support channel ${input.channel ?? "unknown"}`);

    const connection = await this.connections.getForTenant(input.tenantId);
    if (!connection) throw new Error("Meta messaging is not connected for this dealer");
    if (connection.healthState !== "healthy")
      throw new Error(
        `Meta messaging connection is ${connection.healthState}; reconnect it before sending`,
      );
    const requiredScope =
      channel === "messenger"
        ? "pages_messaging"
        : channel === "instagram"
          ? "instagram_manage_messages"
          : "whatsapp_business_messaging";
    if (!connection.grantedScopes.includes(requiredScope))
      throw new Error(
        `Meta ${channel} permission ${requiredScope} was not granted for this dealer`,
      );
    const senderId = senderIdForChannel(channel, connection);
    if (!senderId) throw new Error(`Meta ${channel} sender is not configured for this dealer`);
    const accessToken = accessTokenForChannel(channel, connection);
    if (!accessToken)
      throw new Error(`Meta ${channel} credentials are not configured for this dealer`);

    return {
      send: async () => {
        const result = input.attachment
          ? await this.graph.sendMedia({
              channel,
              senderId,
              uploadSenderId: channel === "instagram" ? connection.pageId : senderId,
              recipientId: input.contactId,
              accessToken,
              file: input.attachment,
            })
          : await this.graph.sendText({
              channel,
              senderId,
              recipientId: input.contactId,
              accessToken,
              text: input.content,
            });
        return { providerMessageId: result.messageId, providerAccountId: senderId };
      },
      onFailure: async (error) => {
        if (error instanceof MetaGraphApiError && (error.status === 401 || error.status === 403)) {
          await this.connections
            .updateHealthState(input.tenantId, error.status === 401 ? "revoked" : "degraded")
            .catch(() => undefined);
        }
      },
    };
  }

  async lookup(): Promise<{ result: "unknown"; error: string }> {
    // Graph API message receipts arrive as webhook events; never retry an
    // ambiguous send based on an unsupported message-id lookup.
    return { result: "unknown", error: "Meta message delivery is confirmed by webhook receipts" };
  }
}
