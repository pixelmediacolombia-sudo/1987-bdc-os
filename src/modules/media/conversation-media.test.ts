import assert from "node:assert/strict";
import test from "node:test";
import { detectMediaFile, validateMediaFile } from "./domain/conversation-media";
import {
  ArchivedConversationAttachmentReader,
  ConversationMediaArchiveWorker,
} from "./application/conversation-media-archive.service";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lRkAAAAASUVORK5CYII=",
  "base64",
);
test("media admission validates bytes, type, bounds and safe original filename", () => {
  assert.equal(detectMediaFile(png).mimeType, "image/png");
  assert.equal(validateMediaFile(png, "image/png", "../../foto\u0000.png").filename, "foto.png");
  assert.throws(() => validateMediaFile(Buffer.from("<script>bad</script>"), "image/png", "a.png"));
  assert.throws(() => validateMediaFile(png, "image/svg+xml", "a.svg"));
  const large = Buffer.alloc(5 * 1024 * 1024 + 1);
  png.copy(large);
  assert.throws(() => validateMediaFile(large, "image/png", "a.png"));
});
test("an archived file survives loss of the provider source", async () => {
  let cached: Buffer | undefined,
    reads = 0,
    writes = 0;
  const repository = {
    getAttached: async () => (cached ? { data: cached } : undefined),
    saveReceived: async (
      _tenant: string,
      _message: string,
      _index: number,
      _reference: unknown,
      file: { bytes: Buffer },
    ) => {
      cached = file.bytes;
      writes++;
    },
  };
  const reader = new ArchivedConversationAttachmentReader(repository as never, {
    read: async () => {
      reads++;
      if (reads > 1) throw new Error("URL expired");
      return png;
    },
  });
  const context = { messageId: "message", index: 0 },
    attachment = { kind: "image" as const, providerMediaId: "media" };
  assert.deepEqual(await reader.read("dealer", "asset", attachment, context), png);
  assert.deepEqual(await reader.read("dealer", "asset", attachment, context), png);
  assert.equal(reads, 1);
  assert.equal(writes, 1);
});
test("unsupported remote media is never archived as an admitted image/audio", async () => {
  let saved = false;
  const reader = new ArchivedConversationAttachmentReader(
    {
      getAttached: async () => undefined,
      saveReceived: async () => {
        saved = true;
      },
    } as never,
    { read: async () => Buffer.from("<html/>") },
  );
  await assert.rejects(
    reader.read("dealer", "asset", { kind: "image" }, { messageId: "m", index: 0 }),
  );
  assert.equal(saved, false);
});
test("archiving failures retain a durable retry rather than claiming stored bytes", async () => {
  let failed = 0,
    claimed = 0;
  const repo = {
    claim: async () =>
      claimed++ === 0
        ? {
            tenantId: "d",
            provider_account_id: "a",
            attachment: { kind: "image" },
            message_id: "m",
            attachment_index: 0,
          }
        : undefined,
    fail: async () => {
      failed++;
    },
  };
  await new ConversationMediaArchiveWorker(repo as never, {
    read: async () => {
      throw new Error("expired");
    },
  }).tick();
  assert.equal(failed, 1);
});
