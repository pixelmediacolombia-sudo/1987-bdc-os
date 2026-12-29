import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import { test } from "node:test";
import {
  downloadRemoteMedia,
  isPublicIPv4,
  readBoundedResponse,
  validateMediaUrl,
} from "@/modules/media/infrastructure/secure-media-download";

function response(
  statusCode: number,
  headers: Record<string, string> = {},
  body: Buffer[] = [],
): IncomingMessage {
  const stream = Readable.from(body) as IncomingMessage;
  stream.statusCode = statusCode;
  stream.headers = headers;
  return stream;
}

test("remote media is disabled without an explicit host and rejects unsafe URL forms", async () => {
  await assert.rejects(downloadRemoteMedia("https://media.example/file.jpg", []), /not configured/);
  for (const url of [
    "http://media.example/file.jpg",
    "https://user:pass@media.example/file.jpg",
    "https://media.example:8443/file.jpg",
    "https://127.0.0.1/file.jpg",
    "https://media.example.evil.test/file.jpg",
  ]) {
    assert.throws(() => validateMediaUrl(new URL(url), ["media.example"]), /not allowed/);
  }
  assert.doesNotThrow(() =>
    validateMediaUrl(new URL("https://media.example/file.jpg"), ["media.example"]),
  );
  assert.throws(
    () => validateMediaUrl(new URL(`https://media.example/${"a".repeat(2048)}`), ["media.example"]),
    /too long/,
  );
});

test("non-public IPv4 ranges are rejected before connection", async () => {
  for (const address of [
    "127.0.0.1",
    "10.1.2.3",
    "172.16.1.2",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.1.1",
    "192.0.0.1",
    "192.0.2.1",
    "198.18.0.1",
    "203.0.113.1",
    "224.0.0.1",
    "::1",
  ]) {
    assert.equal(isPublicIPv4(address), false, address);
  }
  assert.equal(isPublicIPv4("8.8.8.8"), true);
  let requests = 0;
  await assert.rejects(
    downloadRemoteMedia("https://media.example/a.jpg", ["media.example"], {
      resolveAddresses: async () => ["8.8.8.8", "127.0.0.1"],
      requestMedia: async () => {
        requests += 1;
        return response(200);
      },
    }),
    /non-public/,
  );
  assert.equal(requests, 0);
});

test("redirects are revalidated and each allowed hop is resolved and pinned", async () => {
  const calls: string[] = [];
  const dependencies = {
    resolveAddresses: async (hostname: string) => {
      calls.push(`dns:${hostname}`);
      return ["8.8.8.8"];
    },
    requestMedia: async (url: URL, address: string) => {
      calls.push(`request:${url.hostname}:${address}`);
      return url.pathname === "/first"
        ? response(302, { location: "https://media.example/second" })
        : response(200, {}, [Buffer.from("ok")]);
    },
  };
  assert.equal(
    (
      await downloadRemoteMedia("https://media.example/first", ["media.example"], dependencies)
    ).toString(),
    "ok",
  );
  assert.deepEqual(calls, [
    "dns:media.example",
    "request:media.example:8.8.8.8",
    "dns:media.example",
    "request:media.example:8.8.8.8",
  ]);
  calls.length = 0;
  await assert.rejects(
    downloadRemoteMedia("https://media.example/first", ["media.example"], {
      ...dependencies,
      requestMedia: async () => {
        calls.push("request");
        return response(302, { location: "http://127.0.0.1/internal" });
      },
    }),
    /not allowed/,
  );
  assert.deepEqual(calls, ["dns:media.example", "request"]);
});

test("declared and streamed downloads are bounded", async () => {
  await assert.rejects(
    readBoundedResponse(response(200, { "content-length": "100" }), 5),
    /size limit/,
  );
  await assert.rejects(
    readBoundedResponse(response(200, {}, [Buffer.from("1234"), Buffer.from("56")]), 5),
    /size limit/,
  );
  assert.equal(
    (await readBoundedResponse(response(200, {}, [Buffer.from("12345")]), 5)).toString(),
    "12345",
  );
});

test("DNS rebinding across redirects is blocked before the second request", async () => {
  let dnsCalls = 0;
  let requestCalls = 0;
  await assert.rejects(
    downloadRemoteMedia("https://media.example/first", ["media.example"], {
      resolveAddresses: async () => {
        dnsCalls += 1;
        return dnsCalls === 1 ? ["8.8.8.8"] : ["169.254.169.254"];
      },
      requestMedia: async () => {
        requestCalls += 1;
        return response(302, { location: "https://media.example/second" });
      },
    }),
    /non-public/,
  );
  assert.equal(dnsCalls, 2);
  assert.equal(requestCalls, 1);
});

test("hostile redirects (disallowed host, protocol-relative, missing location, too many hops) are rejected", async () => {
  const baseDeps = {
    resolveAddresses: async () => ["8.8.8.8"],
  };
  await assert.rejects(
    downloadRemoteMedia("https://media.example/a", ["media.example"], {
      ...baseDeps,
      requestMedia: async () => response(302, { location: "https://evil.example/payload" }),
    }),
    /host is not allowed/,
  );

  await assert.rejects(
    downloadRemoteMedia("https://media.example/a", ["media.example"], {
      ...baseDeps,
      requestMedia: async () => response(302, { location: "//evil.example/payload" }),
    }),
    /host is not allowed/,
  );

  await assert.rejects(
    downloadRemoteMedia("https://media.example/a", ["media.example"], {
      ...baseDeps,
      requestMedia: async () => response(302, {}),
    }),
    /redirect is not allowed/,
  );

  let hops = 0;
  await assert.rejects(
    downloadRemoteMedia("https://media.example/loop", ["media.example"], {
      ...baseDeps,
      requestMedia: async () => {
        hops += 1;
        return response(302, { location: `https://media.example/hop-${hops}` });
      },
    }),
    /redirect is not allowed/,
  );
  assert.equal(hops, 4);
});

test("empty DNS and non-200 responses fail without returning partial data", async () => {
  await assert.rejects(
    downloadRemoteMedia("https://media.example/a", ["media.example"], {
      resolveAddresses: async () => [],
      requestMedia: async () => response(200),
    }),
    /non-public/,
  );

  await assert.rejects(
    downloadRemoteMedia("https://media.example/a", ["media.example"], {
      resolveAddresses: async () => ["8.8.8.8"],
      requestMedia: async () => response(404),
    }),
    /status 404/,
  );
});
