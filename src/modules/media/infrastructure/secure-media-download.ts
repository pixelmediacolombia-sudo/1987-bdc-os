import { lookup } from "node:dns/promises";
import { request } from "node:https";
import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";

const MAX_REDIRECTS = 3;
const MAX_BYTES = 10 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 20_000;

type DownloadDependencies = {
  resolveAddresses(hostname: string): Promise<string[]>;
  requestMedia(
    url: URL,
    address: string,
    signal: AbortSignal,
    headers?: Record<string, string>,
  ): Promise<IncomingMessage>;
};

const defaultDependencies: DownloadDependencies = {
  resolveAddresses: async (hostname) =>
    (await lookup(hostname, { family: 4, all: true })).map(({ address }) => address),
  requestMedia: requestPinned,
};

/** A remote media host must be explicitly configured before any network request is made. */
export async function downloadRemoteMedia(
  rawUrl: string,
  allowedHosts: readonly string[],
  dependencies: DownloadDependencies = defaultDependencies,
  headers: Record<string, string> = {},
): Promise<Buffer> {
  if (allowedHosts.length === 0) throw new Error("Remote media host is not configured");
  const signal = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
  let url = new URL(rawUrl);
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
    validateMediaUrl(url, allowedHosts);
    const addresses = await withDeadline(dependencies.resolveAddresses(url.hostname), signal);
    if (addresses.length === 0 || addresses.some((address) => !isPublicIPv4(address))) {
      throw new Error("Media host resolves to a non-public address");
    }
    const response = await dependencies.requestMedia(url, addresses[0]!, signal, headers);
    if (isRedirect(response.statusCode)) {
      const location = response.headers.location;
      response.destroy();
      if (!location || redirects === MAX_REDIRECTS)
        throw new Error("Media redirect is not allowed");
      const nextUrl = new URL(location, url);
      if (headers.authorization && nextUrl.origin !== url.origin)
        throw new Error("Authenticated media redirect is not allowed");
      url = nextUrl;
      continue;
    }
    if (response.statusCode !== 200) {
      response.destroy();
      throw new Error(`Media download failed with status ${response.statusCode ?? 0}`);
    }
    return readBoundedResponse(response, MAX_BYTES);
  }
  throw new Error("Media redirect is not allowed");
}

function withDeadline<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error("Media download timed out"));
    const onAbort = () => reject(new Error("Media download timed out"));
    signal.addEventListener("abort", onAbort, { once: true });
    operation.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export function validateMediaUrl(url: URL, allowedHosts: readonly string[]): void {
  const hostname = url.hostname.toLowerCase();
  if (url.href.length > 2048) throw new Error("Media URL is too long");
  if (
    url.protocol !== "https:" ||
    url.port ||
    url.username ||
    url.password ||
    isIP(hostname) !== 0
  ) {
    throw new Error("Media URL is not allowed");
  }
  if (!allowedHosts.some((host) => host.toLowerCase() === hostname)) {
    throw new Error("Media host is not allowed");
  }
}

export function isPublicIPv4(address: string): boolean {
  if (isIP(address) !== 4) return false;
  const [a, b, c] = address.split(".").map(Number);
  if (a === undefined || b === undefined || c === undefined) return false;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && (b === 168 || b === 0 || (b === 88 && c === 99))) return false;
  if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  return true;
}

function requestPinned(
  url: URL,
  address: string,
  signal: AbortSignal,
  headers: Record<string, string> = {},
): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const connection = request(
      url,
      {
        method: "GET",
        signal,
        lookup: (_hostname, _options, callback) => callback(null, address, 4),
        headers: { Accept: "audio/*, image/*", ...headers },
      },
      resolve,
    );
    connection.once("error", reject);
    connection.end();
  });
}

function isRedirect(status: number | undefined): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

export async function readBoundedResponse(
  response: IncomingMessage,
  maxBytes: number,
): Promise<Buffer> {
  const declaredLength = Number(response.headers["content-length"]);
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    response.destroy();
    throw new Error("Media download exceeds size limit");
  }
  const chunks: Buffer[] = [];
  let length = 0;
  try {
    for await (const chunk of response) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      length += bytes.length;
      if (length > maxBytes) throw new Error("Media download exceeds size limit");
      chunks.push(bytes);
    }
  } catch (error) {
    response.destroy();
    throw error;
  }
  return Buffer.concat(chunks, length);
}
