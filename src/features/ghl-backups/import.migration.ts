import type { Pool } from "pg";
import { quotePostgresIdentifier } from "@/infrastructure/database/postgres-identifier";

export async function ensureGhlImportTables(pool: Pool, runtimeRole = "bdc") {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS public.ghl_import_batches (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id UUID NOT NULL, backup_id UUID NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('imported','failed','rolled_back')),
      report JSONB NOT NULL, created_by UUID NOT NULL REFERENCES public.app_users(id),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(), rolled_back_at TIMESTAMPTZ,
      UNIQUE(tenant_id,backup_id), UNIQUE(tenant_id,id),
      FOREIGN KEY(tenant_id,backup_id) REFERENCES public.ghl_backups(tenant_id,id)
    );
    CREATE TABLE IF NOT EXISTS public.ghl_import_records (
      tenant_id UUID NOT NULL, batch_id UUID NOT NULL, location_id TEXT NOT NULL,
      kind TEXT NOT NULL, source_id TEXT NOT NULL, destination_id UUID NOT NULL,
      source_data JSONB NOT NULL, destination_snapshot JSONB,
      PRIMARY KEY(tenant_id,location_id,kind,source_id),
      FOREIGN KEY(tenant_id,batch_id) REFERENCES public.ghl_import_batches(tenant_id,id)
    );
    CREATE INDEX IF NOT EXISTS ghl_import_records_batch ON public.ghl_import_records(tenant_id,batch_id);
  `);
  for (const table of ["ghl_import_batches", "ghl_import_records"])
    await pool.query(`
    ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS ${table}_tenant ON public.${table};
    CREATE POLICY ${table}_tenant ON public.${table} FOR ALL TO PUBLIC
      USING(tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid)
      WITH CHECK(tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid);
    GRANT SELECT,INSERT,UPDATE,DELETE ON public.${table} TO ${quotePostgresIdentifier(runtimeRole)};
  `);
  // Rollback must see references hidden by tenant RLS before CASCADE/SET NULL can fire.
  // Returns a boolean only, for an imported batch in the current tenant; never exposes rows.
  await pool.query(`CREATE OR REPLACE FUNCTION public.ghl_import_has_external_refs(p_batch UUID)
    RETURNS BOOLEAN LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public SET row_security=off AS $$
    DECLARE t UUID; target RECORD; fk RECORD; found BOOLEAN; own_ids UUID[]; linked_ids UUID[];
    BEGIN
      t:=NULLIF(current_setting('app.tenant_id',true),'')::uuid;
      IF t IS NULL OR NOT EXISTS(SELECT 1 FROM public.ghl_import_batches WHERE tenant_id=t AND id=p_batch AND status='imported') THEN RETURN true; END IF;
      FOR target IN SELECT * FROM (VALUES ('contacts','contacts'),('conversations','conversations'),('messages','messages'),('appointments','appointments')) AS v(kind,tbl) LOOP
        SELECT array_agg(destination_id) INTO own_ids FROM public.ghl_import_records WHERE tenant_id=t AND batch_id=p_batch AND kind=target.kind;
        IF own_ids IS NULL THEN CONTINUE; END IF;
        FOR fk IN SELECT ns.nspname AS schema,cl.relname AS tbl,a.attname AS col,
          EXISTS(SELECT 1 FROM pg_attribute x WHERE x.attrelid=cl.oid AND x.attname='id' AND NOT x.attisdropped) AS has_id,
          array_length(c.conkey,1) AS width
          FROM pg_constraint c JOIN pg_class cl ON cl.oid=c.conrelid JOIN pg_namespace ns ON ns.oid=cl.relnamespace
          JOIN pg_attribute a ON a.attrelid=cl.oid AND a.attnum=c.conkey[1]
          WHERE c.contype='f' AND c.confrelid=('public.'||target.tbl)::regclass LOOP
          IF fk.width<>1 THEN RETURN true; END IF;
          SELECT coalesce(array_agg(destination_id),ARRAY[]::uuid[]) INTO linked_ids FROM public.ghl_import_records
            WHERE tenant_id=t AND batch_id=p_batch AND kind IN ('contacts','conversations','messages','appointments') AND kind=fk.tbl;
          IF fk.has_id THEN
            EXECUTE format('SELECT EXISTS(SELECT 1 FROM %I.%I WHERE %I=ANY($1) AND NOT(id=ANY($2)))',fk.schema,fk.tbl,fk.col) INTO found USING own_ids,linked_ids;
          ELSE
            EXECUTE format('SELECT EXISTS(SELECT 1 FROM %I.%I WHERE %I=ANY($1))',fk.schema,fk.tbl,fk.col) INTO found USING own_ids;
          END IF;
          IF found THEN RETURN true; END IF;
        END LOOP;
      END LOOP;
      RETURN false;
    END $$;
    REVOKE ALL ON FUNCTION public.ghl_import_has_external_refs(UUID) FROM PUBLIC;
    GRANT EXECUTE ON FUNCTION public.ghl_import_has_external_refs(UUID) TO ${quotePostgresIdentifier(runtimeRole)};
    GRANT DELETE ON public.contacts,public.conversations,public.messages,public.appointments TO ${quotePostgresIdentifier(runtimeRole)};`);
}
