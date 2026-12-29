export type MetaDeliveryReceipt = {
  accountId: string;
  channel: "fb" | "ig" | "whatsapp";
  recipientId: string;
  messageId?: string;
  watermark?: string;
  status: "sent" | "delivered" | "read" | "failed";
  occurredAt: string;
  errorCode?: string;
};

export interface MetaDeliveryReceiptPort {
  record(receipt: MetaDeliveryReceipt): Promise<void>;
}

export function metaTimestamp(value: unknown, milliseconds = false): string | undefined {
  const number = Number(value);
  const time = milliseconds ? number : number * 1000;
  return Number.isFinite(time) && time > 946684800000 && time < Date.now() + 86400000
    ? new Date(time).toISOString()
    : undefined;
}

const object = (value: unknown): Record<string, any> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : {};
const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

export function parseMetaDeliveryReceipts(payload: unknown): MetaDeliveryReceipt[] {
  const root = object(payload);
  const receipts: MetaDeliveryReceipt[] = [];
  for (const rawEntry of Array.isArray(root.entry) ? root.entry : []) {
    const entry = object(rawEntry);
    if (root.object === "whatsapp_business_account") {
      for (const change of Array.isArray(entry.changes) ? entry.changes : []) {
        const value = object(object(change).value);
        const accountId = text(object(value.metadata).phone_number_id);
        for (const rawStatus of Array.isArray(value.statuses) ? value.statuses : []) {
          const event = object(rawStatus);
          const messageId = text(event.id);
          const recipientId = text(event.recipient_id) ?? text(event.recipient_user_id);
          const occurredAt = metaTimestamp(event.timestamp);
          if (
            !accountId ||
            !messageId ||
            !recipientId ||
            !occurredAt ||
            !["sent", "delivered", "read", "failed"].includes(event.status)
          )
            continue;
          const code = object(Array.isArray(event.errors) ? event.errors[0] : undefined).code;
          receipts.push({
            accountId,
            channel: "whatsapp",
            messageId,
            recipientId,
            status: event.status,
            occurredAt,
            ...(typeof code === "number" ? { errorCode: String(code) } : {}),
          });
        }
      }
    } else if ((root.object === "page" || root.object === "instagram") && text(entry.id)) {
      for (const rawEvent of Array.isArray(entry.messaging) ? entry.messaging : []) {
        const event = object(rawEvent);
        const recipientId = text(object(event.sender).id);
        const occurredAt = metaTimestamp(event.timestamp, true);
        if (!recipientId || !occurredAt) continue;
        const channel = root.object === "page" ? "fb" : "ig";
        const accountId = text(entry.id)!;
        const delivery = object(event.delivery);
        const read = object(event.read);
        // Instagram seen receipts identify a message; Messenger reads use a watermark.
        const readId = text(read.mid);
        const readWatermark = channel === "fb" ? metaTimestamp(read.watermark, true) : undefined;
        if (readId || readWatermark)
          receipts.push({
            accountId,
            channel,
            recipientId,
            status: "read",
            occurredAt,
            ...(readId ? { messageId: readId } : { watermark: readWatermark }),
          });
        if (channel === "fb") {
          const ids = Array.isArray(delivery.mids)
            ? (delivery.mids.map(text).filter(Boolean) as string[])
            : [];
          const watermark = metaTimestamp(delivery.watermark, true);
          if (ids.length)
            for (const messageId of ids)
              receipts.push({
                accountId,
                channel,
                recipientId,
                messageId,
                ...(watermark ? { watermark } : {}),
                status: "delivered",
                occurredAt,
              });
          else if (watermark)
            receipts.push({
              accountId,
              channel,
              recipientId,
              watermark,
              status: "delivered",
              occurredAt,
            });
        }
      }
    }
  }
  return receipts;
}
