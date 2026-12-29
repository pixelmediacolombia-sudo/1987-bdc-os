import type { Pool } from "pg";
import { quotePostgresIdentifier } from "@/infrastructure/database/postgres-identifier";

export function buildConversationAgentsSql(runtimeRole = "bdc"): string {
  const role = quotePostgresIdentifier(runtimeRole);
  return `
CREATE TABLE IF NOT EXISTS public.conversation_agents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenants(dealer_id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  instructions TEXT NOT NULL CHECK (char_length(instructions) BETWEEN 1 AND 3000),
  model TEXT NOT NULL CHECK (model LIKE 'gpt-%'),
  knowledge_base TEXT NOT NULL DEFAULT '' CHECK (char_length(knowledge_base) <= 6000),
  enabled BOOLEAN NOT NULL DEFAULT false,
  created_by_user_id UUID NOT NULL REFERENCES public.app_users(id),
  updated_by_user_id UUID NOT NULL REFERENCES public.app_users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS conversation_agents_tenant_name_uq ON public.conversation_agents(tenant_id,lower(name));
CREATE INDEX IF NOT EXISTS conversation_agents_tenant_enabled_idx ON public.conversation_agents(tenant_id,enabled);
GRANT SELECT,INSERT,UPDATE,DELETE ON public.conversation_agents TO ${role};
ALTER TABLE public.conversation_agents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.conversation_agents FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS conversation_agents_tenant_isolation ON public.conversation_agents;
CREATE POLICY conversation_agents_tenant_isolation ON public.conversation_agents FOR ALL TO PUBLIC
  USING (tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid)
  WITH CHECK (tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid);
`;
}

export async function ensureConversationAgents(pool: Pool, runtimeRole = "bdc"): Promise<void> {
  await pool.query(buildConversationAgentsSql(runtimeRole));
}
