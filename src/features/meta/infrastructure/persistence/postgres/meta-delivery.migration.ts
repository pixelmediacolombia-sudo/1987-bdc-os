export const META_DELIVERY_SQL = `
ALTER TABLE public.messages ADD COLUMN IF NOT EXISTS provider_account_id text;
ALTER TABLE public.messages ADD COLUMN IF NOT EXISTS provider_message_id text;
ALTER TABLE public.messages ADD COLUMN IF NOT EXISTS provider_recipient_id text;
ALTER TABLE public.messages ADD COLUMN IF NOT EXISTS provider_attachments jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE public.messages ADD COLUMN IF NOT EXISTS delivery_status text;
ALTER TABLE public.messages ADD COLUMN IF NOT EXISTS delivery_at timestamptz;
ALTER TABLE public.messages ADD COLUMN IF NOT EXISTS delivery_error_code text;
ALTER TABLE public.messages ADD COLUMN IF NOT EXISTS delivery_source text;

CREATE TABLE IF NOT EXISTS public.meta_message_receipts (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant_id uuid NOT NULL REFERENCES public.tenants(dealer_id) ON DELETE CASCADE,
 receipt_key text NOT NULL,
 account_id text NOT NULL,
 channel text NOT NULL CHECK(channel IN ('fb','ig','whatsapp')),
 recipient_id text NOT NULL,
 provider_message_id text,
 watermark timestamptz,
 status text NOT NULL CHECK(status IN ('sent','delivered','read','failed')),
 occurred_at timestamptz NOT NULL,
 error_code text,
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(tenant_id,receipt_key),
 CHECK(provider_message_id IS NOT NULL OR watermark IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS meta_receipts_message_idx ON public.meta_message_receipts(tenant_id,account_id,recipient_id,provider_message_id);
CREATE INDEX IF NOT EXISTS meta_receipts_watermark_idx ON public.meta_message_receipts(tenant_id,account_id,recipient_id,watermark) WHERE watermark IS NOT NULL;
ALTER TABLE public.meta_message_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.meta_message_receipts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.meta_message_receipts;
CREATE POLICY tenant_isolation ON public.meta_message_receipts USING(tenant_id = NULLIF(current_setting('app.tenant_id',true),'')::uuid) WITH CHECK(tenant_id = NULLIF(current_setting('app.tenant_id',true),'')::uuid);

-- A separate delivery projection preserves the send idempotency state in messages.status.
-- The same trigger reconciles receipts that arrived before the Graph acknowledgment.
CREATE OR REPLACE FUNCTION public.project_meta_message_receipt() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $fn$
DECLARE receipt public.meta_message_receipts%ROWTYPE; current_rank int; next_rank int;
BEGIN
 IF NEW.direction <> 'outbound' OR NEW.provider_account_id IS NULL OR NEW.provider_recipient_id IS NULL THEN RETURN NEW; END IF;
 SELECT r.* INTO receipt FROM public.meta_message_receipts r
 WHERE r.tenant_id=NEW.tenant_id AND r.account_id=NEW.provider_account_id AND r.recipient_id=NEW.provider_recipient_id
 AND ((r.provider_message_id IS NOT NULL AND r.provider_message_id=COALESCE(NEW.provider_message_id,NEW.external_id))
      OR (r.provider_message_id IS NULL AND r.watermark IS NOT NULL AND EXISTS (
        SELECT 1 FROM public.meta_message_receipts proof
        WHERE proof.tenant_id=NEW.tenant_id AND proof.account_id=NEW.provider_account_id
          AND proof.recipient_id=NEW.provider_recipient_id AND proof.channel='fb' AND proof.status='delivered'
          AND proof.provider_message_id=COALESCE(NEW.provider_message_id,NEW.external_id)
          AND proof.watermark <= r.watermark
      )))
 ORDER BY CASE r.status WHEN 'read' THEN 4 WHEN 'delivered' THEN 3 WHEN 'failed' THEN 2 ELSE 1 END DESC,r.occurred_at DESC LIMIT 1;
 IF NOT FOUND THEN RETURN NEW; END IF;
 current_rank := CASE NEW.delivery_status WHEN 'read' THEN 4 WHEN 'delivered' THEN 3 WHEN 'failed' THEN 2 WHEN 'sent' THEN 1 ELSE 0 END;
 next_rank := CASE receipt.status WHEN 'read' THEN 4 WHEN 'delivered' THEN 3 WHEN 'failed' THEN 2 ELSE 1 END;
 IF next_rank > current_rank OR (next_rank=current_rank AND receipt.occurred_at > COALESCE(NEW.delivery_at,'-infinity'::timestamptz)) THEN
   NEW.delivery_status := receipt.status; NEW.delivery_at := receipt.occurred_at; NEW.delivery_error_code := receipt.error_code; NEW.delivery_source := 'meta_webhook';
 END IF;
 RETURN NEW;
END; $fn$;
DROP TRIGGER IF EXISTS project_meta_message_receipt ON public.messages;
CREATE TRIGGER project_meta_message_receipt BEFORE INSERT OR UPDATE OF external_id,provider_message_id,provider_account_id,provider_recipient_id,delivery_status ON public.messages FOR EACH ROW EXECUTE FUNCTION public.project_meta_message_receipt();
`;
