import type { Pool } from "pg";

export async function ensureConversationResponseCycles(pool: Pool): Promise<void> {
  await pool.query(`
    ALTER TABLE public.conversations ADD COLUMN IF NOT EXISTS history_imported BOOLEAN NOT NULL DEFAULT false;
    CREATE TABLE IF NOT EXISTS public.conversation_response_cycles (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id UUID NOT NULL REFERENCES public.tenants(dealer_id) ON DELETE CASCADE,
      conversation_id UUID NOT NULL REFERENCES public.conversations(id) ON DELETE CASCADE,
      opening_message_id UUID NOT NULL,
      opened_at TIMESTAMPTZ NOT NULL,
      last_inbound_message_id UUID NOT NULL,
      last_inbound_at TIMESTAMPTZ NOT NULL,
      closing_message_id UUID,
      closed_at TIMESTAMPTZ,
      CONSTRAINT response_cycle_closure_pair CHECK ((closing_message_id IS NULL) = (closed_at IS NULL))
    );
    CREATE UNIQUE INDEX IF NOT EXISTS conversation_response_cycles_one_open_uq
      ON public.conversation_response_cycles (tenant_id, conversation_id) WHERE closed_at IS NULL;
    CREATE INDEX IF NOT EXISTS conversation_response_cycles_pending_idx
      ON public.conversation_response_cycles (tenant_id, opened_at, conversation_id) WHERE closed_at IS NULL;

    ALTER TABLE public.conversation_response_cycles ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.conversation_response_cycles FORCE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS conversation_response_cycles_isolation ON public.conversation_response_cycles;
    CREATE POLICY conversation_response_cycles_isolation ON public.conversation_response_cycles
      FOR ALL TO PUBLIC
      USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
      WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

    CREATE OR REPLACE FUNCTION public.sync_conversation_response_cycle()
    RETURNS TRIGGER LANGUAGE plpgsql SET search_path = pg_catalog, public AS $cycle$
    BEGIN
      IF current_setting('app.history_import',true)='true' THEN RETURN NEW; END IF;
      IF TG_OP = 'UPDATE' AND NEW.status IS NOT DISTINCT FROM OLD.status THEN
        RETURN NEW;
      END IF;
      IF NEW.direction = 'inbound' AND TG_OP = 'INSERT' THEN
        -- A late imported inbound already answered by a human cannot start a new wait.
        IF EXISTS (
          SELECT 1 FROM public.messages reply
          WHERE reply.tenant_id = NEW.tenant_id AND reply.conversation_id = NEW.conversation_id
            AND reply.direction = 'outbound' AND reply.sender_user_id IS NOT NULL AND reply.status = 'sent'
            AND (reply.created_at, reply.id) >= (NEW.created_at, NEW.id)
        ) THEN
          RETURN NEW;
        END IF;
        INSERT INTO public.conversation_response_cycles
          (tenant_id, conversation_id, opening_message_id, opened_at, last_inbound_message_id, last_inbound_at)
        VALUES (NEW.tenant_id, NEW.conversation_id, NEW.id, NEW.created_at, NEW.id, NEW.created_at)
        ON CONFLICT (tenant_id, conversation_id) WHERE closed_at IS NULL DO UPDATE SET
          opening_message_id = CASE WHEN (EXCLUDED.opened_at, EXCLUDED.opening_message_id) <
            (conversation_response_cycles.opened_at, conversation_response_cycles.opening_message_id)
            THEN EXCLUDED.opening_message_id ELSE conversation_response_cycles.opening_message_id END,
          opened_at = LEAST(conversation_response_cycles.opened_at, EXCLUDED.opened_at),
          last_inbound_message_id = CASE WHEN (EXCLUDED.last_inbound_at, EXCLUDED.last_inbound_message_id) >
            (conversation_response_cycles.last_inbound_at, conversation_response_cycles.last_inbound_message_id)
            THEN EXCLUDED.last_inbound_message_id ELSE conversation_response_cycles.last_inbound_message_id END,
          last_inbound_at = GREATEST(conversation_response_cycles.last_inbound_at, EXCLUDED.last_inbound_at);
      ELSIF NEW.direction = 'outbound' AND NEW.sender_user_id IS NOT NULL AND NEW.status = 'sent' THEN
        UPDATE public.conversation_response_cycles cycle
        SET closed_at = CASE WHEN TG_OP = 'UPDATE' THEN clock_timestamp() ELSE NEW.created_at END,
            closing_message_id = NEW.id
        WHERE cycle.tenant_id = NEW.tenant_id AND cycle.conversation_id = NEW.conversation_id
          AND cycle.closed_at IS NULL
          AND (TG_OP = 'UPDATE' OR (cycle.opened_at, cycle.opening_message_id) <= (NEW.created_at, NEW.id));
      END IF;
      RETURN NEW;
    END;
    $cycle$;
    DROP TRIGGER IF EXISTS messages_sync_response_cycle ON public.messages;
    CREATE TRIGGER messages_sync_response_cycle
      AFTER INSERT OR UPDATE OF status ON public.messages
      FOR EACH ROW EXECUTE FUNCTION public.sync_conversation_response_cycle();

    -- Existing conversations retain their current unanswered wait after migration.
    INSERT INTO public.conversation_response_cycles
      (tenant_id, conversation_id, opening_message_id, opened_at, last_inbound_message_id, last_inbound_at)
    SELECT cv.tenant_id, cv.id, first_inbound.id, first_inbound.created_at,
      last_inbound.id, last_inbound.created_at
    FROM public.conversations cv
    LEFT JOIN LATERAL (
      SELECT m.id, m.created_at FROM public.messages m
      WHERE m.tenant_id=cv.tenant_id AND m.conversation_id=cv.id
        AND m.direction='outbound' AND m.sender_user_id IS NOT NULL AND m.status='sent'
      ORDER BY m.created_at DESC, m.id DESC LIMIT 1
    ) reply ON true
    JOIN LATERAL (
      SELECT m.id, m.created_at FROM public.messages m
      WHERE m.tenant_id=cv.tenant_id AND m.conversation_id=cv.id AND m.direction='inbound'
        AND (reply.id IS NULL OR (m.created_at,m.id) > (reply.created_at,reply.id))
      ORDER BY m.created_at ASC, m.id ASC LIMIT 1
    ) first_inbound ON true
    JOIN LATERAL (
      SELECT m.id, m.created_at FROM public.messages m
      WHERE m.tenant_id=cv.tenant_id AND m.conversation_id=cv.id AND m.direction='inbound'
        AND (reply.id IS NULL OR (m.created_at,m.id) > (reply.created_at,reply.id))
      ORDER BY m.created_at DESC, m.id DESC LIMIT 1
    ) last_inbound ON true
    WHERE NOT cv.history_imported AND NOT EXISTS (
      SELECT 1 FROM public.conversation_response_cycles existing
      WHERE existing.tenant_id=cv.tenant_id AND existing.conversation_id=cv.id
    )
    ON CONFLICT (tenant_id, conversation_id) WHERE closed_at IS NULL DO NOTHING;
  `);
}
