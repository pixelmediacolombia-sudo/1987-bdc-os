import assert from "node:assert/strict";
import test from "node:test";
import { parseMetaDeliveryReceipts } from "./meta-delivery-receipt";
import { parseMetaWebhookPayload } from "./meta-webhook.parser";

test("WhatsApp receipts retain the phone asset, BSUID recipient, time and safe error code", () => {
  const receipts = parseMetaDeliveryReceipts({
    object: "whatsapp_business_account",
    entry: [
      {
        changes: [
          {
            value: {
              metadata: { phone_number_id: "phone-a" },
              statuses: [
                {
                  id: "wamid.1",
                  recipient_user_id: "user-1",
                  timestamp: "1797800000",
                  status: "read",
                },
                {
                  id: "wamid.2",
                  recipient_id: "15550001",
                  timestamp: "1797800001",
                  status: "failed",
                  errors: [{ code: 131047, message: "private provider detail" }],
                },
                { id: "bad", recipient_id: "x", timestamp: "invalid", status: "read" },
              ],
            },
          },
        ],
      },
    ],
  });
  assert.equal(receipts.length, 2);
  assert.deepEqual(receipts[0], {
    accountId: "phone-a",
    channel: "whatsapp",
    messageId: "wamid.1",
    recipientId: "user-1",
    status: "read",
    occurredAt: new Date(1797800000000).toISOString(),
  });
  assert.equal(receipts[1]?.errorCode, "131047");
  assert.equal(JSON.stringify(receipts).includes("private provider detail"), false);
});

test("Messenger watermark and Instagram seen receipts are channel scoped", () => {
  const timestamp = 1797800000000;
  const fb = parseMetaDeliveryReceipts({
    object: "page",
    entry: [
      {
        id: "page-1",
        messaging: [
          {
            sender: { id: "buyer" },
            timestamp,
            delivery: { mids: ["m1", "m2"], watermark: timestamp },
          },
          { sender: { id: "buyer" }, timestamp, read: { watermark: timestamp } },
        ],
      },
    ],
  });
  assert.deepEqual(
    fb.map((r) => [r.channel, r.status, r.messageId, r.watermark]),
    [
      ["fb", "delivered", "m1", new Date(timestamp).toISOString()],
      ["fb", "delivered", "m2", new Date(timestamp).toISOString()],
      ["fb", "read", undefined, new Date(timestamp).toISOString()],
    ],
  );
  const ig = parseMetaDeliveryReceipts({
    object: "instagram",
    entry: [
      { id: "ig-1", messaging: [{ sender: { id: "buyer" }, timestamp, read: { mid: "ig-mid" } }] },
    ],
  });
  assert.equal(ig[0]?.messageId, "ig-mid");
  assert.equal(ig[0]?.channel, "ig");
});

test("incoming media retains literal text, media IDs and the correct timestamp unit", () => {
  const payload = {
    object: "whatsapp_business_account",
    entry: [
      {
        id: "waba",
        changes: [
          {
            value: {
              metadata: { phone_number_id: "phone-a" },
              messages: [
                {
                  id: "wamid.image",
                  from_user_id: "bsuid-buyer",
                  timestamp: "1797800000",
                  type: "image",
                  image: {
                    id: "media-7",
                    mime_type: "image/jpeg",
                    caption: "  Original\nEnglish / Español  ",
                  },
                },
              ],
            },
          },
        ],
      },
    ],
  };
  const [event] = parseMetaWebhookPayload(payload, Buffer.from(JSON.stringify(payload)), "sig");
  assert.equal(event?.inboundMessage?.content, "  Original\nEnglish / Español  ");
  assert.equal(event?.inboundMessage?.attachments?.[0]?.providerMediaId, "media-7");
  assert.equal(event?.inboundMessage?.attachments?.[0]?.mimeType, "image/jpeg");
  assert.equal(event?.inboundMessage?.contactId, "bsuid-buyer");
  const raw = {
    object: "page",
    entry: [
      {
        id: "page-a",
        messaging: [
          {
            timestamp: 1797800000000,
            sender: { id: "page-a" },
            recipient: { id: "buyer" },
            message: { mid: "echo", text: "Literal", is_echo: true },
          },
        ],
      },
    ],
  };
  const [echo] = parseMetaWebhookPayload(raw, Buffer.from("echo"), "sig");
  assert.equal(echo?.humanInterruption?.contactId, "buyer");
  assert.equal(
    echo?.humanInterruption?.staffMessage?.providerOccurredAt,
    new Date(1797800000000).toISOString(),
  );
});

test("the same provider message ID on different assets has separate webhook identities", () => {
  const payload = {
    object: "page",
    entry: ["page-a", "page-b"].map((id) => ({
      id,
      messaging: [{ sender: { id: "buyer" }, message: { mid: "same-mid", text: "Hello" } }],
    })),
  };
  const events = parseMetaWebhookPayload(payload, Buffer.from(JSON.stringify(payload)), "sig");
  assert.equal(events.length, 2);
  assert.notEqual(events[0]?.externalId, events[1]?.externalId);
});
