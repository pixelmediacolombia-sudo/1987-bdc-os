import { createHash } from "node:crypto";
import type {
  InboundWebhookEvent,
  InboundMessage,
  JsonObject,
} from "@/modules/webhooks/domain/inbound-webhook-event";
import { extractCtwaAttribution } from "@/modules/webhooks/domain/ctwa-clid";

import { metaTimestamp } from "./meta-delivery-receipt";

type MetaObject = Record<string, unknown>;

function object(value: unknown): MetaObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as MetaObject)
    : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function buildMessage(input: {
  accountId: string;
  channel: "fb" | "ig" | "whatsapp";
  senderId: string;
  recipientId: string;
  message: MetaObject;
  rawBody: Buffer;
  signature: string;
  payload: JsonObject;
  attributionPayload?: JsonObject;
  timestamp?: number;
}): InboundWebhookEvent {
  const providerMessageId = text(input.message.mid) ?? text(input.message.id);
  const literal = (value: unknown) =>
    typeof value === "string" && value.trim() ? value : undefined;
  const content =
    literal(input.message.text) ??
    literal(object(input.message.image)?.caption) ??
    literal(object(input.message.document)?.caption) ??
    (Array.isArray(input.message.attachments) ? "Mensaje con adjunto" : "");
  const externalId = providerMessageId ?? createHash("sha256").update(input.rawBody).digest("hex");
  const semanticHash = createHash("sha256")
    .update(
      [input.senderId, input.recipientId, content.toLowerCase().replace(/\s+/g, " ")].join("|"),
    )
    .digest("hex");
  const attachments = Array.isArray(input.message.attachments)
    ? input.message.attachments.flatMap((raw): NonNullable<InboundMessage["attachments"]> => {
        const attachment = object(raw);
        const payload = object(attachment?.payload);
        const kind =
          attachment?.type === "image"
            ? "image"
            : attachment?.type === "audio"
              ? "audio"
              : undefined;
        const url = text(payload?.url);
        const providerMediaId = text(payload?.id);
        return kind && (url || providerMediaId)
          ? [
              {
                kind,
                ...(url ? { url } : {}),
                ...(providerMediaId ? { providerMediaId } : {}),
                ...(text(payload?.mime_type) ? { mimeType: text(payload?.mime_type) } : {}),
                ...(text(payload?.filename) ? { filename: text(payload?.filename) } : {}),
                ...(literal(payload?.caption) ? { caption: literal(payload?.caption) } : {}),
              },
            ]
          : [];
      })
    : [];
  const ctwa = extractCtwaAttribution(input.attributionPayload ?? input.payload);
  const rawTimestamp = input.message.timestamp ?? input.timestamp;
  const providerOccurredAt = metaTimestamp(rawTimestamp, input.channel !== "whatsapp");
  const inboundMessage: InboundMessage = {
    externalId,
    providerAccountId: input.accountId,
    providerContent: content,
    ...(providerMessageId ? { providerMessageId } : {}),
    contactId: input.senderId,
    conversationId: `${input.channel}:${input.accountId}:${input.senderId}`,
    channel: input.channel,
    content: content || (attachments.length ? "Mensaje con adjunto" : "").trim(),
    semanticHash,
    ...(attachments.length ? { attachments } : {}),
    ...(ctwa.ctwaClid ? { ctwaClid: ctwa.ctwaClid } : {}),
    ...(ctwa.sourceId ? { ctwaSourceId: ctwa.sourceId } : {}),
    ...(ctwa.campaignId ? { ctwaCampaignId: ctwa.campaignId } : {}),
    ...(providerOccurredAt ? { providerOccurredAt } : {}),
    ...(ctwa.ctwaClid || ctwa.sourceId || ctwa.campaignId
      ? { ctwaCapturedAt: providerOccurredAt ?? new Date().toISOString() }
      : {}),
  };
  const isEcho = input.message.is_echo === true;
  const humanInterruption = isEcho
    ? {
        trigger: "staff_message" as const,
        contactId: input.senderId,
        conversationId: inboundMessage.conversationId,
        staffMessage: { ...inboundMessage, channel: input.channel, content: content || "" },
      }
    : undefined;

  return {
    provider: "meta",
    accountId: input.accountId,
    externalId: `meta:${input.channel}:${input.accountId}:${externalId}`,
    eventType: isEcho ? "meta.message.echo" : "meta.message.received",
    signature: input.signature,
    rawBody: input.rawBody,
    payload: input.payload,
    contactId: input.senderId,
    conversationId: inboundMessage.conversationId,
    ...(humanInterruption ? { humanInterruption } : {}),
    ...(!isEcho ? { inboundMessage } : {}),
  };
}

export function parseMetaWebhookPayload(
  payload: unknown,
  rawBody: Buffer,
  signature: string,
): InboundWebhookEvent[] {
  const root = object(payload);
  if (!root || !Array.isArray(root.entry))
    throw new Error("Meta webhook payload is missing entries");
  const parsed: InboundWebhookEvent[] = [];
  const objectType = text(root.object);

  for (const rawEntry of root.entry) {
    const entry = object(rawEntry);
    if (!entry) continue;
    const entryId = text(entry.id);
    if (!entryId) continue;
    if (objectType === "page" || objectType === "instagram") {
      const channel = objectType === "instagram" ? "ig" : "fb";
      const messaging = Array.isArray(entry.messaging) ? entry.messaging : [];
      for (const rawEvent of messaging) {
        const event = object(rawEvent);
        const message = object(event?.message);
        const senderId =
          message?.is_echo === true
            ? (text(object(event?.recipient)?.id) ?? text(object(event?.sender)?.id))
            : text(object(event?.sender)?.id);
        const recipientId = text(object(event?.recipient)?.id) ?? entryId;
        if (!event || !message || !senderId) continue;
        parsed.push(
          buildMessage({
            accountId: entryId,
            channel,
            senderId,
            recipientId,
            message,
            rawBody,
            signature,
            payload: root as JsonObject,
            attributionPayload: {
              message,
              referral: object(event.referral) ?? object(message.referral),
            },
            timestamp: typeof event.timestamp === "number" ? event.timestamp : undefined,
          }),
        );
      }
    } else if (objectType === "whatsapp_business_account") {
      for (const rawChange of Array.isArray(entry.changes) ? entry.changes : []) {
        const value = object(object(rawChange)?.value);
        const accountId = text(object(value?.metadata)?.phone_number_id);
        if (!value || !accountId) continue;
        for (const rawMessage of Array.isArray(value.messages) ? value.messages : []) {
          const message = object(rawMessage);
          const senderId = text(message?.from) ?? text(message?.from_user_id);
          if (!message || !senderId) continue;
          const normalized: MetaObject = {
            ...message,
            ...(text(object(message.text)?.body) ? { text: object(message.text)?.body } : {}),
            ...(object(message.image)
              ? { attachments: [{ type: "image", payload: object(message.image) }] }
              : {}),
            ...(object(message.audio)
              ? { attachments: [{ type: "audio", payload: object(message.audio) }] }
              : {}),
          };
          const channelContext = object(value.context);
          const recipientId = text(channelContext?.phone_number_id) ?? accountId;
          // Attribution belongs to this message, never to another message in the batch.
          const combinedPayload: JsonObject = { message, referral: object(message.referral) };
          parsed.push(
            buildMessage({
              accountId,
              channel: "whatsapp",
              senderId,
              recipientId,
              message: normalized,
              rawBody,
              signature,
              payload: root as JsonObject,
              attributionPayload: combinedPayload,
            }),
          );
        }
      }
    }
  }

  return parsed;
}
