import type { Pool } from "pg";
import { quotePostgresIdentifier } from "@/infrastructure/database/postgres-identifier";

export async function protectCaptureHistory(pool: Pool, runtimeRole = "bdc") {
  const role = quotePostgresIdentifier(runtimeRole);
  await pool.query(`
    REVOKE UPDATE, DELETE, TRUNCATE ON public.ghl_capture_submissions, public.ghl_capture_history FROM ${role};
    REVOKE UPDATE, DELETE, TRUNCATE ON public.ghl_capture_batches FROM ${role};
    GRANT UPDATE (route_owner, route_version, updated_at) ON public.ghl_capture_batches TO ${role};
  `);
}

export async function ensureCaptureMigrations(pool: Pool, runtimeRole = "bdc") {
  const role = quotePostgresIdentifier(runtimeRole);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS public.ghl_capture_batches (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id uuid NOT NULL REFERENCES public.tenants(dealer_id),
      location_id text NOT NULL,
      checksum text NOT NULL,
      bundle jsonb NOT NULL,
      route_owner text NOT NULL DEFAULT 'ghl' CHECK (route_owner IN ('ghl','qa_alternative')),
      route_version integer NOT NULL DEFAULT 0 CHECK (route_version >= 0),
      delivery_enabled boolean NOT NULL DEFAULT false CHECK (delivery_enabled = false),
      created_by uuid NOT NULL REFERENCES public.app_users(id),
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (tenant_id, id),
      UNIQUE (tenant_id, location_id)
    );
    CREATE TABLE IF NOT EXISTS public.ghl_capture_submissions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id uuid NOT NULL,
      batch_id uuid NOT NULL,
      request_id text NOT NULL,
      form_id text NOT NULL,
      page_id text,
      fingerprint text NOT NULL,
      contact_id uuid NOT NULL REFERENCES public.contacts(id),
      original jsonb NOT NULL,
      alternative jsonb NOT NULL,
      normalized jsonb NOT NULL,
      comparison jsonb NOT NULL,
      route_owner text NOT NULL CHECK (route_owner IN ('ghl','qa_alternative')),
      route_version integer NOT NULL,
      captured_by uuid NOT NULL REFERENCES public.app_users(id),
      created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (tenant_id, batch_id, request_id),
      FOREIGN KEY (tenant_id, batch_id) REFERENCES public.ghl_capture_batches(tenant_id, id)
    );
    CREATE TABLE IF NOT EXISTS public.ghl_capture_history (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id uuid NOT NULL,
      batch_id uuid NOT NULL,
      action text NOT NULL CHECK (action IN ('prepare','return')),
      version integer NOT NULL,
      previous_owner text NOT NULL,
      selected_owner text NOT NULL,
      actor_id uuid NOT NULL REFERENCES public.app_users(id),
      note text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (tenant_id, batch_id, version),
      FOREIGN KEY (tenant_id, batch_id) REFERENCES public.ghl_capture_batches(tenant_id, id)
    );
    CREATE INDEX IF NOT EXISTS ghl_capture_submissions_batch ON public.ghl_capture_submissions(tenant_id, batch_id);
  `);
  for (const table of ["ghl_capture_batches", "ghl_capture_submissions", "ghl_capture_history"]) {
    await pool.query(`
      ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;
      ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;
      DROP POLICY IF EXISTS tenant_isolation ON public.${table};
      CREATE POLICY tenant_isolation ON public.${table}
        USING (tenant_id = NULLIF(current_setting('app.tenant_id',true),'')::uuid)
        WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id',true),'')::uuid);
      GRANT SELECT, INSERT ON public.${table} TO ${role};
    `);
  }
  await protectCaptureHistory(pool, runtimeRole);
}
