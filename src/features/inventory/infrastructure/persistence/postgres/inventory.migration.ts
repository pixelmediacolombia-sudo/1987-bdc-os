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
      imported_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (tenant_id,vin)
    );
    CREATE INDEX IF NOT EXISTS inventory_units_tenant_status_idx ON public.inventory_units (tenant_id,status,branch_code);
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
      imported_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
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
    GRANT SELECT,INSERT,UPDATE ON public.inventory_units TO ${quotePostgresIdentifier(runtimeRole)};
    GRANT SELECT,INSERT ON public.inventory_import_batches TO ${quotePostgresIdentifier(runtimeRole)};
  `);
}
