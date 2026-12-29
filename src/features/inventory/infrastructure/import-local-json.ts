import { readFile, stat } from "node:fs/promises";
import { Pool } from "pg";
import { importInventoryFeed } from "@/features/inventory/application/import-inventory-feed";

async function main(): Promise<void> {
  if (process.env.INVENTORY_LOCAL_IMPORT !== "1" || process.env.NODE_ENV === "production") {
    throw new Error("local_import_disabled");
  }
  const path = process.argv[2];
  const connectionString = process.env.DATABASE_URL;
  if (!path || !connectionString) throw new Error("file_and_database_required");
  if ((await stat(path)).size > 20_000_000) throw new Error("feed_too_large");
  const input = JSON.parse(await readFile(path, "utf8")) as unknown;
  const pool = new Pool({
    connectionString,
    ssl: process.env.PGSSL === "true" ? { rejectUnauthorized: true } : false,
  });
  try {
    const result = await importInventoryFeed(pool, input);
    console.log(JSON.stringify(result));
    if (result.rejected) process.exitCode = 2;
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error("Inventory import failed", error instanceof Error ? error.message : "unknown");
  process.exitCode = 1;
});
