import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { IoredisClient } from "@/modules/control/infrastructure/redis/ioredis-client";
import { RedisLoginAttemptLimiter } from "./redis-login-attempt-limiter";

const enabled = process.env.RUN_REDIS_INTEGRATION_TESTS === "true" && Boolean(process.env.REDIS_URL);

test("login failure limit is atomic and visible to separate Redis clients", { skip: !enabled }, async () => {
  const firstRedis = new IoredisClient(process.env.REDIS_URL!);
  const secondRedis = new IoredisClient(process.env.REDIS_URL!);
  const first = new RedisLoginAttemptLimiter(firstRedis);
  const second = new RedisLoginAttemptLimiter(secondRedis);
  const identifier = `synthetic-${randomUUID()}@example.test`;
  try {
    assert.equal(await first.isLimited(identifier), false);
    await Promise.all(Array.from({ length: 10 }, (_, index) =>
      (index % 2 ? first : second).recordFailure(identifier)));
    assert.equal(await first.isLimited(identifier), true);
    assert.equal(await second.isLimited(identifier), true);
    await first.clear(identifier);
    assert.equal(await second.isLimited(identifier), false);
  } finally {
    await first.clear(identifier);
    await Promise.all([firstRedis.close(), secondRedis.close()]);
  }
});
