import assert from "node:assert/strict";
import test from "node:test";
import type { Pool } from "pg";
import { loadAdminDealerDirectory } from "./route-helpers";

test("Admin directory reads the dealer name stored in the tenant database", async () => {
  const tenantId = "11111111-1111-4111-8111-111111111111";
  const pool = {
    query: async (sql: string) =>
      sql.includes("list_admin_dealer_directory")
        ? {
            rows: [
              {
                id: tenantId,
                name: "Country Club DMV",
                status: "active",
                user_count: 0,
                pending_invitation_count: 0,
              },
            ],
          }
        : { rows: [] },
  } as unknown as Pool;
  const dealers = await loadAdminDealerDirectory(pool);
  assert.equal(dealers.length, 1);
  assert.equal(dealers[0]?.name, "Country Club DMV");
});
