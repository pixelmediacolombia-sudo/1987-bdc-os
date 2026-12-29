import type { Pool } from "pg";
import { quotePostgresIdentifier } from "@/infrastructure/database/postgres-identifier";

export async function ensureOperationMigrations(pool: Pool, runtimeRole = "bdc") {
  await pool.query(`CREATE TABLE IF NOT EXISTS public.ghl_operation_batches(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),tenant_id uuid NOT NULL REFERENCES public.tenants(dealer_id),
 location_id text NOT NULL,checksum text NOT NULL,bundle jsonb NOT NULL,status text NOT NULL CHECK(status IN('imported','rolled_back')),
 created_by uuid NOT NULL REFERENCES public.app_users(id),created_at timestamptz NOT NULL DEFAULT now(),rolled_back_at timestamptz,
 UNIQUE(tenant_id,id),UNIQUE(tenant_id,location_id));
 CREATE TABLE IF NOT EXISTS public.ghl_operation_records(
 tenant_id uuid NOT NULL,batch_id uuid NOT NULL,kind text NOT NULL,source_id text NOT NULL,destination_id uuid NOT NULL,snapshot jsonb NOT NULL,
 PRIMARY KEY(tenant_id,batch_id,kind,source_id),FOREIGN KEY(tenant_id,batch_id) REFERENCES public.ghl_operation_batches(tenant_id,id) ON DELETE CASCADE);
 CREATE INDEX IF NOT EXISTS ghl_operation_records_destination ON public.ghl_operation_records(tenant_id,kind,destination_id);`);
  for (const table of ["ghl_operation_batches", "ghl_operation_records"])
    await pool.query(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;
 DROP POLICY IF EXISTS tenant_isolation ON public.${table};CREATE POLICY tenant_isolation ON public.${table} USING(tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid) WITH CHECK(tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid);
 GRANT SELECT,INSERT,UPDATE ON public.${table} TO ${quotePostgresIdentifier(runtimeRole)};`);
  await pool.query(`CREATE OR REPLACE FUNCTION public.ghl_operations_has_external_refs(p_batch uuid) RETURNS boolean
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public SET row_security=off AS $$
 DECLARE t uuid;target record;fk record;own_ids uuid[];linked_ids uuid[];found boolean;key_col text;
 BEGIN t:=NULLIF(current_setting('app.tenant_id',true),'')::uuid;
 IF t IS NULL OR NOT EXISTS(SELECT 1 FROM public.ghl_operation_batches WHERE tenant_id=t AND id=p_batch AND status='imported') THEN RETURN true;END IF;
 FOR target IN SELECT * FROM(VALUES('contacts','contacts'),('opportunities','opportunities'),('appointments','appointments'),('tasks','crm_tasks'))v(kind,tbl) LOOP
 SELECT array_agg(destination_id) INTO own_ids FROM public.ghl_operation_records WHERE tenant_id=t AND batch_id=p_batch AND kind=target.kind;
 IF own_ids IS NULL THEN CONTINUE;END IF;
 FOR fk IN SELECT ns.nspname AS schema,cl.relname AS tbl,a.attname AS col,array_length(c.conkey,1) AS width,
 EXISTS(SELECT 1 FROM pg_attribute x WHERE x.attrelid=cl.oid AND x.attname='id' AND NOT x.attisdropped) AS has_id
 FROM pg_constraint c JOIN pg_class cl ON cl.oid=c.conrelid JOIN pg_namespace ns ON ns.oid=cl.relnamespace JOIN pg_attribute a ON a.attrelid=cl.oid AND a.attnum=c.conkey[1]
 WHERE c.contype='f' AND c.confrelid=('public.'||target.tbl)::regclass LOOP
 IF fk.width<>1 THEN RETURN true;END IF;
 key_col:=CASE WHEN fk.has_id THEN 'id' WHEN fk.tbl='appointment_evidence' THEN 'appointment_id' ELSE NULL END;
 SELECT coalesce(array_agg(destination_id),ARRAY[]::uuid[]) INTO linked_ids FROM public.ghl_operation_records WHERE tenant_id=t AND batch_id=p_batch AND kind=CASE fk.tbl WHEN 'crm_tasks' THEN 'tasks' WHEN 'appointment_evidence' THEN 'evidence' ELSE fk.tbl END;
 IF key_col IS NULL THEN EXECUTE format('SELECT EXISTS(SELECT 1 FROM %I.%I WHERE %I=ANY($1))',fk.schema,fk.tbl,fk.col) INTO found USING own_ids;
 ELSE EXECUTE format('SELECT EXISTS(SELECT 1 FROM %I.%I WHERE %I=ANY($1) AND NOT(%I=ANY($2)))',fk.schema,fk.tbl,fk.col,key_col) INTO found USING own_ids,linked_ids;END IF;
 IF found THEN RETURN true;END IF;
 END LOOP;
 IF target.kind IN('contacts','opportunities','appointments') THEN
 SELECT coalesce(array_agg(destination_id),ARRAY[]::uuid[]) INTO linked_ids FROM public.ghl_operation_records WHERE tenant_id=t AND batch_id=p_batch AND kind='tasks';
 IF EXISTS(SELECT 1 FROM public.crm_tasks WHERE source_entity_type=CASE target.kind WHEN 'contacts' THEN 'contact' WHEN 'opportunities' THEN 'opportunity' ELSE 'appointment' END AND source_entity_id=ANY(own_ids) AND NOT(id=ANY(linked_ids))) THEN RETURN true;END IF;
 END IF;END LOOP;RETURN false;END $$;
 REVOKE ALL ON FUNCTION public.ghl_operations_has_external_refs(uuid) FROM PUBLIC;GRANT EXECUTE ON FUNCTION public.ghl_operations_has_external_refs(uuid) TO ${quotePostgresIdentifier(runtimeRole)};
 GRANT SELECT,INSERT,UPDATE,DELETE ON public.appointment_evidence TO ${quotePostgresIdentifier(runtimeRole)};
 GRANT DELETE ON public.contacts,public.opportunities,public.appointments,public.crm_tasks TO ${quotePostgresIdentifier(runtimeRole)};`);
}
