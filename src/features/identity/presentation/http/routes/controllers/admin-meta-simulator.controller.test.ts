import assert from "node:assert/strict";
import test from "node:test";
import type { Request, Response } from "express";
import type { Pool } from "pg";
import { AdminMetaSimulatorController } from "./admin-meta-simulator.controller";

function responseCapture() {
  const capture = {
    statusCode: 200,
    body: undefined as unknown,
    headersSent: false,
    status(code: number) {
      capture.statusCode = code;
      return capture;
    },
    json(body: unknown) {
      capture.body = body;
      return capture;
    },
    setHeader() {
      return this;
    },
  };
  return capture as unknown as Response & { statusCode: number; body: unknown };
}

function request(body: unknown = {}) {
  return {
    headers: { cookie: "bdc_os_session=local-sim-admin" },
    body,
    get: () => undefined,
    socket: { remoteAddress: "127.0.0.1" },
  } as unknown as Request;
}

const admin = {
  id: "admin-1",
  email: "admin@local.test",
  display_name: "Local Admin",
  account_type: "admin",
};

test("Meta simulator is admin-only and explicitly reports its disabled state", async () => {
  const pool = { query: async () => ({ rows: [admin] }) } as unknown as Pool;
  const controller = new AdminMetaSimulatorController(pool, false);
  const response = responseCapture();
  await controller.getSettings(request(), response);
  assert.equal(response.statusCode, 404);
  assert.match(JSON.stringify(response.body), /desactivado/);
});

test("Meta simulator rejects any non-loopback callback before attempting storage", async () => {
  let databaseConnections = 0;
  const pool = {
    query: async () => ({ rows: [admin] }),
    connect: async () => {
      databaseConnections += 1;
      throw new Error("unexpected database connection");
    },
  } as unknown as Pool;
  const controller = new AdminMetaSimulatorController(pool, true);
  const response = responseCapture();
  await controller.saveSettings(
    request({
      appId: "local-demo",
      callbackUrl: "https://example.test/callback",
      scopes: ["pages_show_list"],
    }),
    response,
  );
  assert.equal(response.statusCode, 400);
  assert.equal(databaseConnections, 0);
});

test("Meta simulator validates the app ID and accepts only the synthetic permission catalog", async () => {
  const pool = {
    query: async () => ({ rows: [admin] }),
    connect: async () => {
      throw new Error("must reject before persistence");
    },
  } as unknown as Pool;
  const controller = new AdminMetaSimulatorController(pool, true);
  const invalidAppId = responseCapture();
  await controller.saveSettings(
    request({
      appId: "secret value",
      callbackUrl: "http://localhost/callback",
      scopes: ["pages_show_list"],
    }),
    invalidAppId,
  );
  assert.equal(invalidAppId.statusCode, 400);
  const invalidScope = responseCapture();
  await controller.saveSettings(
    request({
      appId: "local-demo",
      callbackUrl: "http://localhost/callback",
      scopes: ["dangerous.write"],
    }),
    invalidScope,
  );
  assert.equal(invalidScope.statusCode, 400);
});
