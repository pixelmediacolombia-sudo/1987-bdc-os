import assert from "node:assert/strict";
import test from "node:test";
import type { Server } from "node:http";
import express from "express";
import { ApexFrontendController } from "./apex-frontend.controller";
import { createHttpApp } from "@/presentation/http/create-http-app";
import { createIdentityRouter } from "@/features/identity/presentation/http/identity.routes";
import type { Pool } from "pg";

async function listening(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
}

function close(server: Server): Promise<void> {
  server.closeAllConnections();
  return new Promise((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
}

test("the frontend proxy serves only its mount without forwarding API credentials", async (context) => {
  const calls: { url: string; cookie?: string; authorization?: string; range?: string }[] = [];
  const frontend = express();
  frontend.use((request, response) => {
    calls.push({
      url: request.originalUrl,
      cookie: request.get("cookie"),
      authorization: request.get("authorization"),
      range: request.get("range"),
    });
    response.setHeader("Set-Cookie", "upstream-cookie=must-not-reach-browser");
    response.setHeader("Content-Security-Policy", "default-src 'self'");
    if (request.path.endsWith("redirect")) return void response.redirect("https://other.example/");
    if (request.path.endsWith("missing.js")) return void response.status(404).end();
    if (request.get("if-none-match") === '"build-one"') return void response.status(304).end();
    response.setHeader("ETag", '"build-one"');
    response.type(request.path.endsWith(".js") ? "application/javascript" : "text/html");
    response.send(
      request.path.endsWith(".js") ? "export const ready = true;" : "<title>HGS Apex</title>",
    );
  });
  const frontendServer = frontend.listen(0, "127.0.0.1");
  const frontendOrigin = await listening(frontendServer);
  context.after(() => close(frontendServer));
  const identity = express.Router();
  identity.get("/session", (_request, response) =>
    response.status(401).json({ authenticated: false }),
  );
  const backend = createHttpApp({
    apexFrontend: { origin: frontendOrigin, production: false },
    identityRouter: identity,
  });
  const backendServer = backend.listen(0, "127.0.0.1");
  const base = await listening(backendServer);
  context.after(() => close(backendServer));

  const canonical = await fetch(`${base}/hgs-apex?invite=qa`, { redirect: "manual" });
  assert.equal(canonical.status, 308);
  assert.equal(canonical.headers.get("location"), "/hgs-apex/?invite=qa");
  assert.equal(calls.length, 0);

  const html = await fetch(`${base}/hgs-apex/?invite=qa`, {
    headers: { cookie: "bdc_os_session=synthetic", authorization: "Bearer synthetic" },
  });
  assert.equal(html.status, 200);
  assert.equal(await html.text(), "<title>HGS Apex</title>");
  assert.equal(html.headers.get("set-cookie"), null);
  assert.equal(html.headers.get("content-security-policy"), "default-src 'self'");
  assert.deepEqual(calls[0], {
    url: "/hgs-apex/?invite=qa",
    cookie: undefined,
    authorization: undefined,
    range: undefined,
  });

  const script = await fetch(`${base}/hgs-apex/assets/app.js`, {
    headers: { range: "bytes=0-99" },
  });
  assert.match(script.headers.get("content-type") ?? "", /javascript/);
  assert.equal(await script.text(), "export const ready = true;");
  assert.equal(calls.at(-1)?.range, "bytes=0-99");
  const head = await fetch(`${base}/hgs-apex/assets/app.js`, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
  assert.equal((await fetch(`${base}/hgs-apex/assets/missing.js`)).status, 404);
  assert.equal((await fetch(`${base}/hgs-apex/redirect`)).status, 502);
  assert.equal(
    (await fetch(`${base}/hgs-apex/`, { headers: { "if-none-match": '"build-one"' } })).status,
    304,
  );
  assert.equal((await fetch(`${base}/hgs-apex/`, { method: "POST" })).status, 405);
  assert.equal((await fetch(`${base}/hgs-apex-other`)).status, 404);
  assert.equal((await fetch(`${base}/health`)).status, 200);
  assert.equal((await fetch(`${base}/auth/session`)).status, 401);
});

test("the public path is disabled without an origin and rejects unsupported origin configuration", async (context) => {
  for (const origin of [
    "https://user:secret@frontend.example",
    "https://frontend.example/path",
    "file:///tmp/app",
  ]) {
    assert.throws(() => new ApexFrontendController(origin));
  }
  assert.throws(() => new ApexFrontendController("http://frontend:8080", true));
  const server = createHttpApp().listen(0, "127.0.0.1");
  const base = await listening(server);
  context.after(() => close(server));
  assert.equal((await fetch(`${base}/hgs-apex/`)).status, 404);
});

test("the invitation form returns to the configured frontend subpath", async (context) => {
  const identity = createIdentityRouter({} as Pool, {
    production: true,
    publicAppUrl: "https://bdc.1987marketing.com/hgs-apex/",
  });
  const server = createHttpApp({ identityRouter: identity }).listen(0, "127.0.0.1");
  const base = await listening(server);
  context.after(() => close(server));
  const page = await fetch(`${base}/auth/invitations/accept?token=${"a".repeat(43)}`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.ok(html.includes('const loginUrl="https://bdc.1987marketing.com/hgs-apex/"'));
  assert.ok(html.includes("fetch('/auth/invitations/accept'"));
});
