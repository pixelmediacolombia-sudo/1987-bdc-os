import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import express from "express";
import test from "node:test";
import type { Pool } from "pg";
import { createIdentityRouter } from "@/features/identity/presentation/http/identity.routes";
import { IoredisClient } from "@/modules/control/infrastructure/redis/ioredis-client";
import { RedisLoginAttemptLimiter } from "./redis-login-attempt-limiter";

const enabled =
  process.env.RUN_REDIS_INTEGRATION_TESTS === "true" && Boolean(process.env.REDIS_URL);

test(
  "login failure limit is atomic and visible to separate Redis clients",
  { skip: !enabled },
  async () => {
    const firstRedis = new IoredisClient(process.env.REDIS_URL!);
    const secondRedis = new IoredisClient(process.env.REDIS_URL!);
    const first = new RedisLoginAttemptLimiter(firstRedis);
    const second = new RedisLoginAttemptLimiter(secondRedis);
    const identifier = `synthetic-${randomUUID()}@example.test`;
    try {
      assert.equal(await first.isLimited(identifier), false);
      await Promise.all(
        Array.from({ length: 10 }, (_, index) =>
          (index % 2 ? first : second).recordFailure(identifier),
        ),
      );
      assert.equal(await first.isLimited(identifier), true);
      assert.equal(await second.isLimited(identifier), true);
      await first.clear(identifier);
      assert.equal(await second.isLimited(identifier), false);
    } finally {
      await first.clear(identifier);
      await Promise.all([firstRedis.close(), secondRedis.close()]);
    }
  },
);

test("two HTTP servers enforce one Redis-backed login limit", { skip: !enabled }, async () => {
  const redisClients = [
    new IoredisClient(process.env.REDIS_URL!),
    new IoredisClient(process.env.REDIS_URL!),
  ];
  const email = `synthetic-${randomUUID()}@example.test`;
  const pool = { query: async () => ({ rows: [] }) } as unknown as Pool;
  const servers = redisClients.map((redis) => {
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
  try {
    await Promise.all(servers.map((server) => once(server, "listening")));
    const urls = servers.map((server) => {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      return `http://127.0.0.1:${address.port}/auth/login`;
    });
    const login = (url: string) =>
      fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, password: "synthetic-wrong-password" }),
      });
    for (let index = 0; index < 10; index += 1) {
      assert.equal((await login(urls[index % 2]!)).status, 401);
    }
    assert.equal((await login(urls[0]!)).status, 429);
    assert.equal((await login(urls[1]!)).status, 429);
  } finally {
    await Promise.all(
      servers.map(
        (server) =>
          new Promise<void>((resolve, reject) =>
            server.close((error) => (error ? reject(error) : resolve())),
          ),
      ),
    );
    await Promise.all(
      redisClients.map(async (redis) => {
        const limiter = new RedisLoginAttemptLimiter(redis);
        await limiter.clear(`127.0.0.1:${email}`);
        await limiter.clear(`::ffff:127.0.0.1:${email}`);
        await redis.close();
      }),
    );
  }
});
