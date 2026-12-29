import assert from "node:assert/strict";
import test from "node:test";
import { MetaAttachmentReader } from "./meta-attachment.reader";

test("WhatsApp media uses the owning dealer token server side and enforces the size bound", async () => {
  let lookups = 0,
    downloads = 0;
  const reader = new MetaAttachmentReader(
    {
      getForTenant: async (tenantId: string) =>
        tenantId === "dealer-a"
          ? {
              healthState: "healthy",
              grantedScopes: ["whatsapp_business_messaging"],
              whatsappPhoneNumberId: "phone-a",
              whatsappAccessToken: "private-token",
            }
          : undefined,
      updateHealthState: async () => {},
    } as never,
    [],
    "https://graph.test",
    "v27.0",
    async (_url, init) => {
      lookups++;
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer private-token");
      return Response.json({
        url: "https://lookaside.fbsbx.com/media",
        file_size: 3,
        mime_type: "image/jpeg",
      });
    },
    async (url, hosts, _dependencies, headers) => {
      downloads++;
      assert.equal(url, "https://lookaside.fbsbx.com/media");
      assert.deepEqual(hosts, ["lookaside.fbsbx.com"]);
      assert.equal(headers?.authorization, "Bearer private-token");
      return Buffer.from("img");
    },
  );
  await assert.rejects(
    reader.read("dealer-b", "phone-a", { kind: "image", providerMediaId: "media" }),
    /unavailable/,
  );
  await assert.rejects(
    reader.read("dealer-a", "phone-b", { kind: "image", providerMediaId: "media" }),
    /unavailable/,
  );
  assert.equal(lookups, 0);
  assert.equal(
    (
      await reader.read("dealer-a", "phone-a", { kind: "image", providerMediaId: "media" })
    ).toString(),
    "img",
  );
  assert.equal(downloads, 1);
});

test("unsupported/oversized WhatsApp media is rejected before download", async () => {
  let downloads = 0;
  const reader = new MetaAttachmentReader(
    {
      getForTenant: async () => ({
        healthState: "healthy",
        grantedScopes: ["whatsapp_business_messaging"],
        whatsappPhoneNumberId: "a",
        whatsappAccessToken: "token",
      }),
      updateHealthState: async () => {},
    } as never,
    [],
    undefined,
    undefined,
    async () =>
      Response.json({
        url: "https://lookaside.fbsbx.com/a",
        file_size: 20 * 1024 * 1024,
        mime_type: "image/jpeg",
      }),
    async () => {
      downloads++;
      return Buffer.alloc(0);
    },
  );
  await assert.rejects(
    reader.read("dealer", "a", { kind: "image", providerMediaId: "media" }),
    /too large/,
  );
  assert.equal(downloads, 0);
});
