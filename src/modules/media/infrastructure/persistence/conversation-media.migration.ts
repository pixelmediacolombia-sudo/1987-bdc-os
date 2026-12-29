export const CONVERSATION_MEDIA_SQL = `
CREATE TABLE IF NOT EXISTS public.conversation_media_files (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES public.tenants(dealer_id) ON DELETE CASCADE,
 conversation_id uuid NOT NULL REFERENCES public.conversations(id) ON DELETE CASCADE,
 message_id uuid REFERENCES public.messages(id) ON DELETE CASCADE, attachment_index int CHECK(attachment_index BETWEEN 0 AND 9),
 origin text NOT NULL CHECK(origin IN ('inbound','outbound')), uploaded_by uuid REFERENCES public.app_users(id),
 kind text NOT NULL CHECK(kind IN ('image','audio')), mime_type text NOT NULL, filename text NOT NULL,
 byte_length int NOT NULL CHECK(byte_length BETWEEN 1 AND 10485760), sha256 text NOT NULL, data bytea NOT NULL,
 stored_at timestamptz NOT NULL DEFAULT now(), CHECK(octet_length(data)=byte_length),
 CHECK((message_id IS NULL AND attachment_index IS NULL) OR (message_id IS NOT NULL AND attachment_index IS NOT NULL)),
 UNIQUE(tenant_id,message_id,attachment_index)
);
CREATE INDEX IF NOT EXISTS conversation_media_conversation_idx ON public.conversation_media_files(tenant_id,conversation_id);
ALTER TABLE public.conversation_media_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.conversation_media_files FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.conversation_media_files;
CREATE POLICY tenant_isolation ON public.conversation_media_files USING(tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid) WITH CHECK(tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid);

CREATE TABLE IF NOT EXISTS public.conversation_media_archive_jobs (
 tenant_id uuid NOT NULL REFERENCES public.tenants(dealer_id) ON DELETE CASCADE,
 message_id uuid NOT NULL REFERENCES public.messages(id) ON DELETE CASCADE, attachment_index int NOT NULL CHECK(attachment_index BETWEEN 0 AND 9),
 state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','processing','stored','failed')),
 attempts int NOT NULL DEFAULT 0, next_attempt_at timestamptz NOT NULL DEFAULT now(),
 lease_token uuid, lease_until timestamptz, last_error text,
 PRIMARY KEY(tenant_id,message_id,attachment_index)
);
ALTER TABLE public.conversation_media_archive_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.conversation_media_archive_jobs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.conversation_media_archive_jobs;
CREATE POLICY tenant_isolation ON public.conversation_media_archive_jobs USING(tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid) WITH CHECK(tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid);
CREATE INDEX IF NOT EXISTS conversation_media_jobs_due_idx ON public.conversation_media_archive_jobs(next_attempt_at,lease_until) WHERE state<>'stored';

CREATE OR REPLACE FUNCTION public.enqueue_conversation_media_archive() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $fn$
BEGIN
 INSERT INTO public.conversation_media_archive_jobs(tenant_id,message_id,attachment_index)
 SELECT NEW.tenant_id,NEW.id,(item.ordinality-1)::int FROM jsonb_array_elements(NEW.provider_attachments) WITH ORDINALITY item(value,ordinality)
 WHERE item.ordinality<=10 AND item.value->>'kind' IN ('image','audio') AND NOT(item.value ? 'archiveId')
 ON CONFLICT DO NOTHING;
 RETURN NEW;
END;$fn$;
DROP TRIGGER IF EXISTS enqueue_conversation_media_archive ON public.messages;
CREATE TRIGGER enqueue_conversation_media_archive AFTER INSERT OR UPDATE OF provider_attachments ON public.messages FOR EACH ROW EXECUTE FUNCTION public.enqueue_conversation_media_archive();
INSERT INTO public.conversation_media_archive_jobs(tenant_id,message_id,attachment_index)
SELECT m.tenant_id,m.id,(item.ordinality-1)::int FROM public.messages m CROSS JOIN LATERAL jsonb_array_elements(m.provider_attachments) WITH ORDINALITY item(value,ordinality)
WHERE item.ordinality<=10 AND item.value->>'kind' IN ('image','audio') AND NOT(item.value ? 'archiveId') ON CONFLICT DO NOTHING;

-- Internal worker discovery discloses tenant IDs only. File bytes always require a tenant context.
CREATE OR REPLACE FUNCTION public.pending_media_archive_tenants() RETURNS SETOF uuid LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public AS $fn$
 SELECT DISTINCT tenant_id FROM public.conversation_media_archive_jobs WHERE state<>'stored' AND next_attempt_at<=now() AND (lease_until IS NULL OR lease_until<now()) LIMIT 20;
$fn$;
REVOKE ALL ON FUNCTION public.pending_media_archive_tenants() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pending_media_archive_tenants() TO __RUNTIME_ROLE__;
`;
