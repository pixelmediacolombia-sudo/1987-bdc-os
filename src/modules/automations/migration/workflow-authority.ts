import type { PoolClient } from "pg";
import type { AutomationEvent } from "../domain/automation-event";

export async function workflowAuthority(
  client: PoolClient,
  tenantId: string,
  workflowId: string,
  revision: number,
  event?: AutomationEvent,
): Promise<boolean> {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
    `workflow-migration:${tenantId}:${workflowId}`,
  ]);
  const item = (
    await client.query<{ owner: string; approved_revision: number; kind: string }>(
      "SELECT owner,approved_revision,kind FROM public.workflow_migration_items WHERE tenant_id=$1 AND workflow_id=$2",
      [tenantId, workflowId],
    )
  ).rows[0];
  if (!item) return true;
  if (
    item.owner !== "hgs" ||
    item.approved_revision !== revision ||
    !event ||
    event.origin !== "system"
  )
    return false;
  const contactId = "contactId" in event.payload ? event.payload.contactId : undefined;
  if (!contactId) return false;
  const contact = (
    await client.query<{ provider_contact_id: string }>(
      "SELECT provider_contact_id FROM public.contacts WHERE tenant_id=$1 AND id=$2",
      [tenantId, contactId],
    )
  ).rows[0];
  return contact?.provider_contact_id === `qa-local:automation:apx-g06:${workflowId}`;
}
