import type { Pool } from "pg";

export const CREATE_IDENTITY_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS public.app_users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT NOT NULL,
  display_name TEXT NOT NULL,
  password_hash TEXT,
  account_type TEXT NOT NULL CHECK (account_type IN ('admin', 'user')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('invited', 'active', 'disabled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS app_users_email_lower_uq
  ON public.app_users (lower(email));

CREATE UNIQUE INDEX IF NOT EXISTS app_users_single_platform_admin_uq
  ON public.app_users (account_type)
  WHERE account_type = 'admin';

CREATE TABLE IF NOT EXISTS public.user_tenant_memberships (
  user_id UUID NOT NULL REFERENCES public.app_users(id) ON DELETE CASCADE,
  tenant_id UUID NOT NULL REFERENCES public.tenants(dealer_id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, tenant_id)
);

CREATE INDEX IF NOT EXISTS user_tenant_memberships_tenant_idx
  ON public.user_tenant_memberships (tenant_id, user_id);

ALTER TABLE public.user_tenant_memberships
  ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'advisor' CHECK (role IN ('manager', 'advisor'));

-- A dealer login has one company context. Never resolve legacy conflicts by deleting memberships.
DO $single_dealer$
BEGIN
  IF EXISTS (SELECT user_id FROM public.user_tenant_memberships GROUP BY user_id HAVING count(*)>1) THEN
    RAISE EXCEPTION 'single_dealer_membership_conflict: reconcile existing accounts before migration'
      USING ERRCODE='23514';
  END IF;
END;
$single_dealer$;
CREATE UNIQUE INDEX IF NOT EXISTS user_tenant_memberships_single_dealer_uq
  ON public.user_tenant_memberships (user_id);

CREATE TABLE IF NOT EXISTS public.app_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES public.app_users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS app_sessions_user_expiry_idx
  ON public.app_sessions (user_id, expires_at DESC)
  WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS public.dealer_api_access_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES public.app_users(id) ON DELETE CASCADE,
  tenant_id UUID NOT NULL REFERENCES public.tenants(dealer_id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  token_hash TEXT NOT NULL UNIQUE,
  token_prefix TEXT NOT NULL,
  scopes TEXT[] NOT NULL CHECK (scopes <@ ARRAY[
    'contacts:read','contacts:write','conversations:read','conversations:manage','messages:send',
    'opportunities:read','opportunities:write','tasks:read','tasks:write','appointments:read','appointments:write',
    'calendar:availability:write','reports:read','notifications:read','notifications:write','webhooks:read','webhooks:manage',
    'automations:read','automations:draft:write','automations:simulate','automations:publish','automations:retry',
    'agents:read','agents:write','agents:draft:generate','settings:profile:read','settings:profile:write',
    'meta:connection:read','meta:capi:read'
  ]::TEXT[] AND cardinality(scopes) > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  last_used_at TIMESTAMPTZ,
  usage_window_started_at TIMESTAMPTZ NOT NULL DEFAULT date_trunc('minute', now()),
  usage_count INTEGER NOT NULL DEFAULT 0 CHECK (usage_count >= 0),
  revoked_at TIMESTAMPTZ
);

ALTER TABLE public.dealer_api_access_tokens ADD COLUMN IF NOT EXISTS usage_window_started_at TIMESTAMPTZ NOT NULL DEFAULT date_trunc('minute', now());
ALTER TABLE public.dealer_api_access_tokens ADD COLUMN IF NOT EXISTS usage_count INTEGER NOT NULL DEFAULT 0 CHECK (usage_count >= 0);

CREATE INDEX IF NOT EXISTS dealer_api_access_tokens_owner_idx
  ON public.dealer_api_access_tokens (user_id, tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS dealer_api_access_tokens_active_hash_idx
  ON public.dealer_api_access_tokens (token_hash, expires_at)
  WHERE revoked_at IS NULL;

ALTER TABLE public.tenants ALTER COLUMN ghl_location_id DROP NOT NULL;
DROP TRIGGER IF EXISTS tenants_sync_location_route ON public.tenants;
DROP FUNCTION IF EXISTS public.sync_tenant_location_route();

CREATE TABLE IF NOT EXISTS public.dealer_invitations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenants(dealer_id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  display_name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  invited_by UUID NOT NULL REFERENCES public.app_users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  accepted_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ
);

ALTER TABLE public.dealer_invitations
  ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'advisor' CHECK (role IN ('manager', 'advisor'));

CREATE INDEX IF NOT EXISTS dealer_invitations_pending_email_idx
  ON public.dealer_invitations (lower(email), tenant_id, expires_at DESC)
  WHERE accepted_at IS NULL AND revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS public.dealer_profile_settings (
  tenant_id UUID PRIMARY KEY REFERENCES public.tenants(dealer_id) ON DELETE CASCADE,
  contact_email TEXT NOT NULL DEFAULT '',
  contact_phone TEXT NOT NULL DEFAULT '',
  business_address TEXT NOT NULL DEFAULT '',
  country_region TEXT NOT NULL DEFAULT '',
  website TEXT NOT NULL DEFAULT '',
  currency_code CHAR(3) NOT NULL DEFAULT 'USD' CHECK (currency_code ~ '^[A-Z]{3}$'),
  language_code TEXT NOT NULL DEFAULT 'es' CHECK (language_code IN ('es', 'en')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.platform_meta_simulator_settings (
  id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id = TRUE),
  app_id TEXT NOT NULL DEFAULT 'local-meta-app',
  callback_url TEXT NOT NULL DEFAULT 'http://localhost:3000/oauth/meta/callback',
  scopes TEXT[] NOT NULL DEFAULT ARRAY['pages_show_list','pages_messaging','instagram_basic','instagram_manage_messages','whatsapp_business_messaging']::TEXT[],
  updated_by UUID REFERENCES public.app_users(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO public.platform_meta_simulator_settings (id) VALUES (TRUE) ON CONFLICT (id) DO NOTHING;
UPDATE public.platform_meta_simulator_settings SET callback_url='http://localhost:3000/oauth/meta/callback'
 WHERE id=TRUE AND callback_url='http://localhost:3000/backend/auth/meta/callback';
COMMENT ON TABLE public.platform_meta_simulator_settings IS
  'Synthetic Meta OAuth simulator settings only. Never used for real Meta connections and contains no secrets.';

-- Existing opportunity amounts were entered and displayed as COP. Keep the
-- historical default explicit; newly created dealers use USD above.
INSERT INTO public.dealer_profile_settings (tenant_id, currency_code, language_code)
SELECT dealer_id, 'COP', 'es' FROM public.tenants
ON CONFLICT (tenant_id) DO NOTHING;

ALTER TABLE public.dealer_profile_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.dealer_profile_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS dealer_profile_settings_tenant_scope ON public.dealer_profile_settings;
CREATE POLICY dealer_profile_settings_tenant_scope ON public.dealer_profile_settings
  FOR ALL TO PUBLIC
  USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), '')::uuid))
  WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), '')::uuid));

COMMENT ON TABLE public.app_users IS
  'Human login accounts for HGS CRM. Dealers/companies remain tenants.';
COMMENT ON TABLE public.user_tenant_memberships IS
  'Binds each regular HGS CRM login to a single dealer. Global administration uses a separate account type.';
COMMENT ON TABLE public.app_sessions IS
  'Opaque, revocable web sessions. Only a SHA-256 digest of the browser token is stored.';
COMMENT ON TABLE public.dealer_api_access_tokens IS
  'Per-advisor, single-dealer HGS CRM API tokens. Only token SHA-256 digests are stored; delegation is limited to supported read scopes and contacts:write.';
COMMENT ON TABLE public.dealer_invitations IS
  'Single-use, expiring dealer invitations. Only a SHA-256 digest of the invitation token is stored.';
`;

export async function ensureIdentityTables(pool: Pool): Promise<void> {
  await pool.query("BEGIN");
  try {
    await pool.query(CREATE_IDENTITY_TABLES_SQL);
    await pool.query("COMMIT");
  } catch (error) {
    await pool.query("ROLLBACK");
    throw error;
  }
}
