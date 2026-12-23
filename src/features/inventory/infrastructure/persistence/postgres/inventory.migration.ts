import type { Pool } from "pg";
import { quotePostgresIdentifier } from "@/infrastructure/database/postgres-identifier";

export async function ensureInventoryTables(pool: Pool, runtimeRole = "bdc"): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS public.inventory_units (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id UUID NOT NULL REFERENCES public.tenants(dealer_id) ON DELETE CASCADE,
      source_id TEXT NOT NULL,
      vin TEXT NOT NULL,
      branch_code TEXT NOT NULL,
      stock_number TEXT NOT NULL,
      year INT NOT NULL,
      make TEXT NOT NULL,
      model TEXT NOT NULL,
      trim TEXT,
      condition TEXT NOT NULL CHECK (condition IN ('new','used')),
      price_cents BIGINT NOT NULL CHECK (price_cents>=0),
      currency CHAR(3) NOT NULL,
      mileage INT NOT NULL CHECK (mileage>=0),
      promotional_terms TEXT,
      status TEXT NOT NULL CHECK (status IN ('available','reserved','sold','unavailable')),
      source_updated_at TIMESTAMPTZ NOT NULL,
      listing_url TEXT,
      photo_urls JSONB NOT NULL DEFAULT '[]'::jsonb,
      content_hash CHAR(64) NOT NULL,
      row_version INT NOT NULL DEFAULT 1,
      confirmed_version INT NOT NULL DEFAULT 0,
      confirmed_at TIMESTAMPTZ,
      imported_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (tenant_id,vin)
    );
    CREATE INDEX IF NOT EXISTS inventory_units_tenant_status_idx ON public.inventory_units (tenant_id,status,branch_code);
    ALTER TABLE public.inventory_units
      ADD COLUMN IF NOT EXISTS confirmed_version INT NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS confirmed_at TIMESTAMPTZ;
    CREATE TABLE IF NOT EXISTS public.inventory_sources (
      tenant_id UUID NOT NULL REFERENCES public.tenants(dealer_id) ON DELETE CASCADE,
      source_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('active','interrupted')),
      last_confirmed_at TIMESTAMPTZ,
      interrupted_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (tenant_id,source_id)
    );
    CREATE TABLE IF NOT EXISTS public.inventory_import_batches (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id UUID NOT NULL REFERENCES public.tenants(dealer_id) ON DELETE CASCADE,
      source_id TEXT NOT NULL,
      feed_hash CHAR(64) NOT NULL,
      total_rows INT NOT NULL,
      inserted_rows INT NOT NULL,
      updated_rows INT NOT NULL,
      unchanged_rows INT NOT NULL,
      rejected_rows INT NOT NULL,
      confirmation_status TEXT NOT NULL DEFAULT 'partial' CHECK (confirmation_status IN ('confirmed','partial','interrupted')),
      imported_by_user_id UUID REFERENCES public.app_users(id) ON DELETE SET NULL,
      imported_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    ALTER TABLE public.inventory_import_batches
      ADD COLUMN IF NOT EXISTS confirmation_status TEXT NOT NULL DEFAULT 'partial',
      ADD COLUMN IF NOT EXISTS imported_by_user_id UUID REFERENCES public.app_users(id) ON DELETE SET NULL;
    CREATE INDEX IF NOT EXISTS inventory_import_batches_tenant_idx ON public.inventory_import_batches (tenant_id,source_id,imported_at DESC);
    ALTER TABLE public.inventory_units ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.inventory_units FORCE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS inventory_units_tenant ON public.inventory_units;
    CREATE POLICY inventory_units_tenant ON public.inventory_units FOR ALL TO PUBLIC
      USING (tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid)
      WITH CHECK (tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid);
    ALTER TABLE public.inventory_import_batches ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.inventory_import_batches FORCE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS inventory_import_batches_tenant ON public.inventory_import_batches;
    CREATE POLICY inventory_import_batches_tenant ON public.inventory_import_batches FOR ALL TO PUBLIC
      USING (tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid)
      WITH CHECK (tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid);
    ALTER TABLE public.inventory_sources ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.inventory_sources FORCE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS inventory_sources_tenant ON public.inventory_sources;
    CREATE POLICY inventory_sources_tenant ON public.inventory_sources FOR ALL TO PUBLIC
      USING (tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid)
      WITH CHECK (tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid);
    GRANT SELECT,INSERT,UPDATE ON public.inventory_units TO ${quotePostgresIdentifier(runtimeRole)};
    GRANT SELECT,INSERT ON public.inventory_import_batches TO ${quotePostgresIdentifier(runtimeRole)};
    GRANT SELECT,INSERT,UPDATE ON public.inventory_sources TO ${quotePostgresIdentifier(runtimeRole)};
  `);
}
