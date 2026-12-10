import type { Pool } from "pg";

export async function ensureDealerPolicyOverrides(pool: Pool, runtimeRole = "bdc"): Promise<void> {
  const role = runtimeRole.replace(/"/g, '""');
  await pool.query(`
    CREATE TABLE IF NOT EXISTS public.dealer_policy_versions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id uuid NOT NULL REFERENCES public.tenants(dealer_id) ON DELETE CASCADE,
      version integer NOT NULL CHECK (version > 0),
      base_policy_version text NOT NULL,
      overrides jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(overrides) = 'object'),
      created_by uuid NOT NULL REFERENCES public.app_users(id),
      created_at timestamptz NOT NULL DEFAULT now(),
      restored_from_version integer,
      UNIQUE (tenant_id, version),
      UNIQUE (tenant_id, id)
    );
    CREATE TABLE IF NOT EXISTS public.dealer_policy_active (
      tenant_id uuid PRIMARY KEY REFERENCES public.tenants(dealer_id) ON DELETE CASCADE,
      version_id uuid NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now(),
      FOREIGN KEY (tenant_id, version_id) REFERENCES public.dealer_policy_versions(tenant_id, id)
    );
    CREATE TABLE IF NOT EXISTS public.dealer_policy_previews (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id uuid NOT NULL REFERENCES public.tenants(dealer_id) ON DELETE CASCADE,
      actor_user_id uuid NOT NULL REFERENCES public.app_users(id) ON DELETE CASCADE,
      expected_version integer NOT NULL DEFAULT 0,
      overrides jsonb NOT NULL CHECK (jsonb_typeof(overrides) = 'object'),
      expires_at timestamptz NOT NULL DEFAULT now() + interval '10 minutes'
    );
    CREATE INDEX IF NOT EXISTS dealer_policy_versions_tenant_created_idx ON public.dealer_policy_versions(tenant_id, created_at DESC);
    DO $immutability$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'dealer_policy_versions_immutable') THEN
        CREATE FUNCTION public.reject_dealer_policy_version_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'dealer policy versions are immutable'; END $$;
        CREATE TRIGGER dealer_policy_versions_immutable BEFORE UPDATE OR DELETE ON public.dealer_policy_versions
          FOR EACH ROW EXECUTE FUNCTION public.reject_dealer_policy_version_mutation();
      END IF;
    END $immutability$;
    CREATE OR REPLACE FUNCTION public.reject_dealer_policy_version_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF TG_OP = 'DELETE' AND NOT EXISTS (SELECT 1 FROM public.tenants WHERE dealer_id = OLD.tenant_id) THEN
        RETURN OLD;
      END IF;
      RAISE EXCEPTION 'dealer policy versions are immutable';
    END $$;
    ALTER TABLE public.dealer_policy_versions ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.dealer_policy_versions FORCE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS dealer_policy_versions_scope ON public.dealer_policy_versions;
    CREATE POLICY dealer_policy_versions_scope ON public.dealer_policy_versions FOR ALL TO PUBLIC
      USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
      WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
    ALTER TABLE public.dealer_policy_active ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.dealer_policy_active FORCE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS dealer_policy_active_scope ON public.dealer_policy_active;
    CREATE POLICY dealer_policy_active_scope ON public.dealer_policy_active FOR ALL TO PUBLIC
      USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
      WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
    ALTER TABLE public.dealer_policy_previews ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.dealer_policy_previews FORCE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS dealer_policy_previews_scope ON public.dealer_policy_previews;
    CREATE POLICY dealer_policy_previews_scope ON public.dealer_policy_previews FOR ALL TO PUBLIC
      USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
      WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
    GRANT SELECT, INSERT ON public.dealer_policy_versions TO "${role}";
    GRANT SELECT, INSERT, UPDATE ON public.dealer_policy_active TO "${role}";
    GRANT SELECT, INSERT, DELETE ON public.dealer_policy_previews TO "${role}";
  `);
}
