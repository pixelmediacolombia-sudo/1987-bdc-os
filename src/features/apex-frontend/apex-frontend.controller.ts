import type { Request, Response } from "express";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const REQUEST_HEADERS = ["accept", "if-none-match", "if-modified-since", "range", "if-range"];
const RESPONSE_HEADERS = [
  "content-type",
  "cache-control",
  "etag",
  "last-modified",
  "content-range",
  "accept-ranges",
  "content-security-policy",
  "x-content-type-options",
  "x-frame-options",
  "referrer-policy",
  "permissions-policy",
];

export class ApexFrontendController {
  private readonly frontendOrigin: string;

  constructor(frontendOrigin: string, production = false) {
    const target = new URL(frontendOrigin);
    if (
      !["http:", "https:"].includes(target.protocol) ||
      (production && target.protocol !== "https:") ||
      target.username ||
      target.password ||
      target.pathname !== "/" ||
      target.search ||
      target.hash
    ) {
      throw new Error(
        "HGS_APEX_FRONTEND_ORIGIN must be an origin without credentials or paths and use HTTPS in production",
      );
    }
    this.frontendOrigin = target.origin;
  }

  async serve(request: Request, response: Response): Promise<void> {
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.setHeader("Allow", "GET, HEAD");
      response.status(405).end();
      return;
    }

    let target: URL;
    try {
      const incoming = new URL(request.originalUrl, "http://hgs.invalid");
      if (incoming.pathname === "/hgs-apex") {
        response.redirect(308, `/hgs-apex/${incoming.search}`);
        return;
      }
      const decodedPath = decodeURIComponent(incoming.pathname);
      if (
        !incoming.pathname.startsWith("/hgs-apex/") ||
        decodedPath.includes("\\") ||
        decodedPath.split("/").some((segment) => segment === "." || segment === "..")
      ) {
        response.status(404).json({ error: "Not found" });
        return;
      }
      target = new URL(`${incoming.pathname}${incoming.search}`, this.frontendOrigin);
      if (target.host === request.get("host")) {
        response
          .status(502)
          .json({ error: "El destino del frontend no puede ser el mismo servicio." });
        return;
      }
    } catch {
      response.status(400).json({ error: "Ruta de HGS Apex inválida." });
      return;
    }

    const disconnected = new AbortController();
    const onClose = () => disconnected.abort();
    response.once("close", onClose);
    try {
      const headers = new Headers({ "accept-encoding": "identity" });
      for (const name of REQUEST_HEADERS) {
        const value = request.get(name);
        if (value) headers.set(name, value);
      }
      // This upstream serves public frontend assets. Session cookies and
      // authorization belong to the API and must not be sent to it.
      const upstream = await fetch(target, {
        method: request.method,
        headers,
        redirect: "manual",
        signal: AbortSignal.any([disconnected.signal, AbortSignal.timeout(30_000)]),
      });
      if (upstream.status >= 300 && upstream.status < 400 && upstream.status !== 304) {
        await upstream.body?.cancel();
        response.status(502).json({ error: "El frontend devolvió una redirección inesperada." });
        return;
      }
      for (const name of RESPONSE_HEADERS) {
        const value = upstream.headers.get(name);
        if (value) response.setHeader(name, value);
      }
      response.status(upstream.status);
      if (request.method === "HEAD" || !upstream.body) {
        await upstream.body?.cancel();
        response.end();
        return;
      }
      await pipeline(
        Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]),
        response,
      );
    } catch {
      if (!response.headersSent && !response.destroyed) {
        response.status(502).json({ error: "No pudimos cargar HGS Apex. Inténtalo de nuevo." });
      } else if (!response.destroyed) {
        response.destroy();
      }
    } finally {
      response.off("close", onClose);
    }
  }
}
