import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import {
  createMetaFixture,
  removeMetaFixture,
} from "@/features/reports/presentation/http/meta-signals.local.fixture";

export async function createRecordsFixture(pool: Pool) {
  const meta = await createMetaFixture(pool);
  const tasks = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const suffix = randomUUID().slice(0, 8);
  const taskTitles = [
    "APX08 · confirmar visita",
    "APX08 · seguimiento gestor",
    "APX08 · seguimiento contacto",
    "APX08 · tarea ajena",
  ].map((title) => `${title} · ${suffix}`);
  const fixture = { ...meta, tasks, taskTitles, contactName: `APX08 · comprador QA · ${suffix}` };
  try {
    await pool.query(
      "UPDATE public.contacts SET display_name=$1 WHERE id=$2 AND provider_contact_id LIKE 'manual:meta-test:%'",
      [fixture.contactName, meta.contacts[0]],
    );
    for (let i = 0; i < tasks.length; i++) {
      const foreign = i === 3;
      await pool.query(
        `INSERT INTO public.crm_tasks(id,tenant_id,contact_id,source_entity_type,source_entity_id,title,description,assigned_user_id,due_at)
        VALUES($1,$2,$3,$4,$5,$6,'Seguimiento sintético APX08; sin envío externo.',$7,now()+interval '1 day')`,
        [
          tasks[i],
          meta.dealers[foreign ? 1 : 0],
          meta.contacts[foreign ? 1 : 0],
          i === 2 ? "contact" : "opportunity",
          i === 2 ? meta.contacts[0] : meta.opportunities[i],
          taskTitles[i],
          foreign ? null : meta.users[i === 1 ? 0 : 1],
        ],
      );
    }
    return fixture;
  } catch (error) {
    await removeRecordsFixture(pool, fixture);
    throw error;
  }
}

export async function removeRecordsFixture(
  pool: Pool,
  fixture: Awaited<ReturnType<typeof createRecordsFixture>>,
): Promise<void> {
  await pool.query(
    `DELETE FROM public.crm_tasks t USING public.contacts c
    WHERE t.contact_id=c.id AND t.tenant_id=c.tenant_id AND t.id=ANY($1::uuid[])
      AND c.id=ANY($2::uuid[]) AND c.provider_contact_id LIKE 'manual:meta-test:%'`,
    [fixture.tasks, fixture.contacts],
  );
  await removeMetaFixture(pool, fixture);
}
