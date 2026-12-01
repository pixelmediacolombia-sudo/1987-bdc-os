import { randomUUID } from "node:crypto";
import type {
  OutboundMessageProviderPort,
  OutboundMessageRequest,
  ProviderOutboundMessage,
} from "@/modules/control/application/ports/outbound-message-sender.port";

/** A local-only sink: the delivery row already stores the message body in Postgres. */
export class LocalAutomationMessageOutboxProvider implements OutboundMessageProviderPort {
  async send(_input: OutboundMessageRequest): Promise<ProviderOutboundMessage> {
    return {
      providerMessageId: `local-outbox:${randomUUID()}`,
      providerStatus: "local_recorded",
    };
  }
}
