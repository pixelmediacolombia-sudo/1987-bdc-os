import assert from "node:assert/strict";
import test from "node:test";
import type { Request, Response } from "express";
import type { Pool } from "pg";
import { ContactReportsController } from "./contact-reports.controller";

test("contact report errors do not log database details or user data", async () => {
  const sentinel = "synthetic-private-contact-value";
  const databaseError = Object.assign(new Error(sentinel), { code: "23505", detail: sentinel });
  const pool = {
    query: async () => {
      throw databaseError;
    },
  } as unknown as Pool;
  const request = {
    headers: { cookie: "bdc_os_session=synthetic-session" },
    query: {},
  } as unknown as Request;
  let responseStatus = 0;
  let responseBody: unknown;
  const response = {
    headersSent: false,
    status(code: number) {
      responseStatus = code;
      return this;
    },
    json(body: unknown) {
      responseBody = body;
      return this;
    },
  } as unknown as Response;
  const logs: unknown[][] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => {
    logs.push(args);
  };
  try {
    await new ContactReportsController(pool).getContacts(request, response);
  } finally {
    console.error = originalError;
  }
  assert.equal(responseStatus, 500);
  assert.deepEqual(responseBody, { error: "No pudimos cargar los reportes de contactos." });
  assert.equal(JSON.stringify(logs).includes(sentinel), false);
  assert.match(JSON.stringify(logs), /23505/);
});
