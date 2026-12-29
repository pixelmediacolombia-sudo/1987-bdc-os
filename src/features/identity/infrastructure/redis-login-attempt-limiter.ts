import { createHash } from "node:crypto";
import type { IoredisClient } from "@/modules/control/infrastructure/redis/ioredis-client";

type RedisCounter = Pick<IoredisClient, "get" | "incrementWithExpiry" | "del">;

const MAX_FAILED_ATTEMPTS = 10;
const FAILED_ATTEMPT_WINDOW_SECONDS = 15 * 60;

export class RedisLoginAttemptLimiter {
  constructor(private readonly redis: RedisCounter) {}

  private key(identifier: string): string {
    return `auth:login:fail:${createHash("sha256").update(identifier).digest("hex")}`;
  }

  async isLimited(identifier: string): Promise<boolean> {
    return Number((await this.redis.get(this.key(identifier))) ?? 0) >= MAX_FAILED_ATTEMPTS;
  }

  async recordFailure(identifier: string): Promise<void> {
    await this.redis.incrementWithExpiry(this.key(identifier), FAILED_ATTEMPT_WINDOW_SECONDS);
  }

  async clear(identifier: string): Promise<void> {
    await this.redis.del(this.key(identifier));
  }
}
