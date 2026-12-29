import assert from "node:assert/strict";
import test from "node:test";
import {
  MetaGraphApiClient,
  MetaGraphApiError,
  type MetaMessagingChannel,
} from "./meta-graph-api.client";

const bytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
for (const channel of ["messenger", "instagram", "whatsapp"] as MetaMessagingChannel[])
  test(`${channel} uploads file bytes privately, then sends the provider attachment ID`, async () => {
    const requests: Array<{ url: string; body: unknown }> = [];
    const client = new MetaGraphApiClient("https://graph.test", "v27.0", async (input, init) => {
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer dealer-token");
      const url = String(input);
      assert.equal(url.includes("access_token"), false);
      requests.push({ url, body: init?.body });
      if (init?.body instanceof FormData) {
        const blob = init.body.get(channel === "whatsapp" ? "file" : "filedata") as Blob;
        assert.deepEqual(Buffer.from(await blob.arrayBuffer()), bytes);
        if (channel === "instagram") {
          assert.equal(init.body.get("platform"), "instagram");
          assert.match(url, /page-id\/message_attachments$/);
        }
        if (channel === "whatsapp") assert.equal(init.body.get("messaging_product"), "whatsapp");
        return Response.json(
          channel === "whatsapp" ? { id: "uploaded" } : { attachment_id: "uploaded" },
        );
      }
      return Response.json(
        channel === "whatsapp" ? { messages: [{ id: "sent-mid" }] } : { message_id: "sent-mid" },
      );
    });
    const result = await client.sendMedia({
      channel,
      senderId: channel === "instagram" ? "ig-id" : "sender-id",
      uploadSenderId: channel === "instagram" ? "page-id" : "sender-id",
      recipientId: "buyer",
      accessToken: "dealer-token",
      file: { kind: "image", mimeType: "image/png", filename: "ñ.png", bytes },
    });
    assert.equal(result.messageId, "sent-mid");
    assert.equal(requests.length, 2);
    const body = JSON.parse(String(requests[1]?.body));
    if (channel === "whatsapp") {
      assert.equal(body.to, "buyer");
      assert.deepEqual(body.image, { id: "uploaded" });
    } else
      assert.deepEqual(body.message.attachment, {
        type: "image",
        payload: { attachment_id: "uploaded" },
      });
  });
test("upload errors are safe to retry; an uncertain send response cannot be automatically repeated", async () => {
  const file = { kind: "image" as const, mimeType: "image/png", filename: "x.png", bytes },
    input = {
      channel: "whatsapp" as const,
      senderId: "phone",
      uploadSenderId: "phone",
      recipientId: "buyer",
      accessToken: "token",
      file,
    };
  const upload = new MetaGraphApiClient("https://graph.test", "v27.0", async () => {
    throw new Error("timeout");
  });
  await assert.rejects(
    upload.sendMedia(input),
    (error: unknown) => error instanceof MetaGraphApiError && !error.deliveryAttempted,
  );
  const send = new MetaGraphApiClient("https://graph.test", "v27.0", async (_url, init) => {
    if (init?.body instanceof FormData) return Response.json({ id: "uploaded" });
    throw new Error("timeout");
  });
  await assert.rejects(
    send.sendMedia(input),
    (error: unknown) => error instanceof MetaGraphApiError && error.deliveryAttempted,
  );
});
