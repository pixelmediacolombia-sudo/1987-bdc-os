import { loadAppConfig } from "@/infrastructure/config/env.config";
import { createPostgresPool } from "@/infrastructure/database/postgres-pool";
import { IoredisClient } from "@/modules/control/infrastructure/redis/ioredis-client";
import { initializeDatabase } from "@/infrastructure/startup/database-initializer";
import { createBackendRuntime } from "@/infrastructure/startup/create-backend-runtime";
import { safeErrorLabel } from "@/infrastructure/logging/safe-error";

function connectionUsername(databaseUrl: string): string {
  try {
    return new URL(databaseUrl).username || "unspecified";
  } catch {
    return "invalid";
  }
}

async function start(): Promise<void> {
  const config = loadAppConfig();
  const pool = createPostgresPool(config.databaseUrl, config.pgSsl);
  const migrationPool = config.migrationDatabaseUrl
    ? createPostgresPool(config.migrationDatabaseUrl, config.pgSsl)
    : pool;
  const redis = new IoredisClient(config.redisUrl);
  try {
    const runtimeRoleResult = await pool.query<{ role: string }>("SELECT current_user AS role");
    const runtimeRole = runtimeRoleResult.rows[0]?.role;
    if (!runtimeRole) throw new Error("DATABASE_URL did not resolve to a PostgreSQL runtime role");
    if (config.nodeEnv === "production") {
      const migrationRoleResult = await migrationPool.query<{ role: string }>(
        "SELECT current_user AS role",
      );
      const migrationRole = migrationRoleResult.rows[0]?.role;
      if (!migrationRole || migrationRole === runtimeRole) {
        throw new Error(
          `DATABASE_MIGRATION_URL must use a distinct schema-owner role from DATABASE_URL (configured runtime user=${connectionUsername(config.databaseUrl)}, runtime=${runtimeRole}; configured migration user=${connectionUsername(config.migrationDatabaseUrl ?? "")}, migration=${migrationRole ?? "missing"})`,
        );
      }
    }
    await initializeDatabase(migrationPool, runtimeRole);
  } finally {
    if (migrationPool !== pool) await migrationPool.end();
  }
  const runtime = await createBackendRuntime(config, pool, redis);
  const server = runtime.app.listen(config.port, () =>
    console.log(`1987 HGS CRM backend listening on port ${config.port}`),
  );

  const shutdown = (signal: string) => {
    console.log(`Received ${signal}; shutting down`);
    server.close(() => void runtime.shutdown());
  };
  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
}

start().catch((error: unknown) => {
  console.error("Backend startup failed", safeErrorLabel(error));
  process.exitCode = 1;
});
