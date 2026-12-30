import type { Pool } from "pg";
import { quotePostgresIdentifier } from "@/infrastructure/database/postgres-identifier";

export async function protectPilotHistory(pool: Pool, runtimeRole = "bdc") {
  const role = quotePostgresIdentifier(runtimeRole);
  await pool.query(`
    REVOKE UPDATE, DELETE, TRUNCATE ON public.pilot_qa_records, public.pilot_qa_events FROM ${role};
    REVOKE UPDATE, DELETE, TRUNCATE ON public.pilot_qa_runs FROM ${role};
    GRANT UPDATE (state, version, updated_at) ON public.pilot_qa_runs TO ${role};
  `);
}

export async function ensurePilotRehearsals(pool: Pool, runtimeRole = "bdc") {
  const role = quotePostgresIdentifier(runtimeRole);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS public.pilot_qa_runs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id uuid NOT NULL REFERENCES public.tenants(dealer_id),
      case_key text NOT NULL,
      title text NOT NULL,
      scope text NOT NULL DEFAULT 'qa_only' CHECK (scope='qa_only'),
      state text NOT NULL DEFAULT 'prepared' CHECK (state IN ('prepared','verified','needs_review','returned')),
      version integer NOT NULL DEFAULT 1 CHECK (version>0),
      refs jsonb NOT NULL,
      original_routes jsonb NOT NULL,
      created_by uuid NOT NULL REFERENCES public.app_users(id),
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (tenant_id,id),
      UNIQUE (tenant_id,case_key)
    );
    CREATE TABLE IF NOT EXISTS public.pilot_qa_records (
      tenant_id uuid NOT NULL,
      run_id uuid NOT NULL,
      kind text NOT NULL,
      record_key text NOT NULL,
      snapshot jsonb NOT NULL,
      PRIMARY KEY (tenant_id,run_id,kind,record_key),
      FOREIGN KEY (tenant_id,run_id) REFERENCES public.pilot_qa_runs(tenant_id,id)
    );
    CREATE TABLE IF NOT EXISTS public.pilot_qa_events (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id uuid NOT NULL,
      run_id uuid NOT NULL,
      version integer NOT NULL,
      action text NOT NULL CHECK (action IN ('prepare','verify','return')),
      fingerprint text NOT NULL,
      matched boolean NOT NULL,
      evidence jsonb NOT NULL,
      note text NOT NULL,
      actor_id uuid NOT NULL REFERENCES public.app_users(id),
      created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (tenant_id,run_id,version),
      FOREIGN KEY (tenant_id,run_id) REFERENCES public.pilot_qa_runs(tenant_id,id)
    );
  `);
  for (const table of ["pilot_qa_runs", "pilot_qa_records", "pilot_qa_events"]) {
    await pool.query(`
      ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;
      ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;
      DROP POLICY IF EXISTS tenant_isolation ON public.${table};
      CREATE POLICY tenant_isolation ON public.${table}
        USING (tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid)
        WITH CHECK (tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid);
      GRANT SELECT,INSERT ON public.${table} TO ${role};
    `);
  }
  await protectPilotHistory(pool, runtimeRole);
}
