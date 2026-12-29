import test from "node:test";
import assert from "node:assert/strict";
import type { PoolClient } from "pg";
import type { AutomationEvent } from "../domain/automation-event";
import { workflowAuthority } from "./workflow-authority";

const workflow = "541ae84a-cd5d-47ea-89e4-18c557b045cc";
const event = { origin: "system", payload: { contactId: "contact" } } as AutomationEvent;
const client = (item: unknown, provider = `qa-local:automation:apx-g06:${workflow}`) =>
  ({
    query: async (sql: string) => ({
      rows: sql.includes("FROM public.workflow_migration_items")
        ? item
          ? [item]
          : []
        : sql.includes("FROM public.contacts")
          ? [{ provider_contact_id: provider }]
          : [],
    }),
  }) as unknown as PoolClient;
test("unmanaged workflows retain their existing execution behavior", async () =>
  assert.equal(await workflowAuthority(client(null), "tenant", workflow, 1, event), true));
test("origin ownership and unapproved revisions stop HGS actions", async () => {
  assert.equal(
    await workflowAuthority(
      client({ owner: "ghl", approved_revision: 1 }),
      "tenant",
      workflow,
      1,
      event,
    ),
    false,
  );
  assert.equal(
    await workflowAuthority(
      client({ owner: "hgs", approved_revision: 1 }),
      "tenant",
      workflow,
      2,
      event,
    ),
    false,
  );
});
test("only explicit system QA runs for their own fixture are admitted", async () => {
  assert.equal(
    await workflowAuthority(
      client({ owner: "hgs", approved_revision: 1 }),
      "tenant",
      workflow,
      1,
      event,
    ),
    true,
  );
  assert.equal(
    await workflowAuthority(
      client({ owner: "hgs", approved_revision: 1 }, "real-customer"),
      "tenant",
      workflow,
      1,
      event,
    ),
    false,
  );
  assert.equal(
    await workflowAuthority(client({ owner: "hgs", approved_revision: 1 }), "tenant", workflow, 1, {
      ...event,
      origin: "meta_webhook",
    }),
    false,
  );
});
test("managed QA workflows cannot call a model through the unscoped authority path", async () =>
  assert.equal(
    await workflowAuthority(client({ owner: "hgs", approved_revision: 1 }), "tenant", workflow, 1),
    false,
  ));
