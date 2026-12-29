import assert from "node:assert/strict";
import { once } from "node:events";
import express from "express";
import test from "node:test";
import type { Pool } from "pg";
import { createIdentityRouter } from "@/features/identity/presentation/http/identity.routes";
import { RedisLoginAttemptLimiter } from "./redis-login-attempt-limiter";

test("login failures are shared by two backend instances", async (context) => {
  const counters = new Map<string, number>();
  const ttlSeconds: number[] = [];
  const redis = {
    get: async (key: string) => String(counters.get(key) ?? 0),
    incrementWithExpiry: async (key: string, ttl: number) => {
      ttlSeconds.push(ttl);
      const count = (counters.get(key) ?? 0) + 1;
      counters.set(key, count);
      return count;
    },
    del: async (key: string) => Number(counters.delete(key)),
  };
  const pool = { query: async () => ({ rows: [] }) } as unknown as Pool;
  const servers = [0, 1].map(() => {
    const app = express();
    app.use(express.json());
    app.use(
      "/auth",
      createIdentityRouter(pool, {
        production: false,
        loginAttemptLimiter: new RedisLoginAttemptLimiter(redis),
      }),
    );
    return app.listen(0, "127.0.0.1");
  });
  context.after(async () => {
    await Promise.all(
      servers.map(
        (server) =>
          new Promise<void>((resolve, reject) =>
            server.close((error) => (error ? reject(error) : resolve())),
          ),
      ),
    );
  });
  await Promise.all(servers.map((server) => once(server, "listening")));
  const urls = servers.map((server) => {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    return `http://127.0.0.1:${address.port}/auth/login`;
  });
  const login = async (url: string) =>
    fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "synthetic@example.test", password: "wrong" }),
    });
  for (let index = 0; index < 10; index += 1) {
    assert.equal((await login(urls[index % 2]!)).status, 401);
  }
  assert.equal((await login(urls[0]!)).status, 429);
  assert.equal((await login(urls[1]!)).status, 429);
  assert.deepEqual(ttlSeconds, Array(10).fill(900));
  assert.equal(counters.size, 1);
  assert.doesNotMatch([...counters.keys()][0]!, /synthetic@example\.test|127\.0\.0\.1/);
});
