-- Esquema inicial do PREÇO CERTO.
-- Reproduz as 10 tabelas existentes no projeto Supabase.

CREATE TABLE IF NOT EXISTS public.users (
  id text PRIMARY KEY,
  email text UNIQUE NOT NULL,
  password_hash text NOT NULL,
  email_verified integer NOT NULL DEFAULT 0,
  verify_token text,
  verify_token_expires bigint,
  reset_token text,
  reset_token_expires bigint,
  account_status text NOT NULL DEFAULT 'ativa',
  created_at bigint NOT NULL
);

CREATE TABLE IF NOT EXISTS public.sessions (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES public.users(id),
  created_at bigint NOT NULL,
  expires_at bigint NOT NULL
);

CREATE TABLE IF NOT EXISTS public.subscriptions (
  user_id text PRIMARY KEY REFERENCES public.users(id),
  status text NOT NULL DEFAULT 'trial',
  trial_started_at bigint NOT NULL,
  trial_ends_at bigint NOT NULL,
  current_period_end bigint,
  canceled_at bigint,
  admin_block integer NOT NULL DEFAULT 0,
  admin_block_reason text,
  manual_grant_until bigint,
  manual_grant_reason text,
  gateway text,
  gateway_customer_id text,
  last_event_at bigint
);

CREATE TABLE IF NOT EXISTS public.app_settings (
  key text PRIMARY KEY,
  value text NOT NULL
);

CREATE TABLE IF NOT EXISTS public.stores (
  user_id text PRIMARY KEY REFERENCES public.users(id),
  nome text NOT NULL DEFAULT '',
  taxa_fixa_cent bigint NOT NULL DEFAULT 0,
  margem_alvo_bp bigint,
  margem_minima_bp bigint NOT NULL DEFAULT 0,
  terminar_em_90 integer NOT NULL DEFAULT 0,
  onboarding_completo integer NOT NULL DEFAULT 0,
  custos_fixos_cent bigint NOT NULL DEFAULT 0,
  meta_lucro_cent bigint NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS public.store_fees (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES public.users(id),
  nome text NOT NULL,
  rate_bp bigint NOT NULL
);

CREATE TABLE IF NOT EXISTS public.products (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES public.users(id),
  nome text NOT NULL,
  custo_compra_cent bigint NOT NULL,
  outros_custos_cent bigint NOT NULL DEFAULT 0,
  preco_atual_cent bigint NOT NULL,
  margem_alvo_bp bigint,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL
);

CREATE TABLE IF NOT EXISTS public.payment_events (
  id text PRIMARY KEY,
  provider text NOT NULL,
  provider_event_id text NOT NULL,
  event_type text NOT NULL,
  user_id text,
  raw text NOT NULL,
  received_at bigint NOT NULL,
  processed integer NOT NULL DEFAULT 0,
  UNIQUE (provider, provider_event_id)
);

CREATE TABLE IF NOT EXISTS public.kit_purchases (
  id text PRIMARY KEY,
  provider text NOT NULL,
  provider_order_id text NOT NULL,
  email text NOT NULL,
  status text NOT NULL DEFAULT 'aprovada',
  purchased_at bigint NOT NULL,
  claimed_user_id text REFERENCES public.users(id),
  claimed_at bigint,
  UNIQUE (provider, provider_order_id)
);

CREATE TABLE IF NOT EXISTS public.trial_registry (
  email text PRIMARY KEY,
  first_trial_started_at bigint NOT NULL
);

CREATE INDEX IF NOT EXISTS sessions_user_id_idx ON public.sessions(user_id);
CREATE INDEX IF NOT EXISTS store_fees_user_id_idx ON public.store_fees(user_id);
CREATE INDEX IF NOT EXISTS products_user_id_idx ON public.products(user_id);
CREATE INDEX IF NOT EXISTS kit_purchases_email_idx ON public.kit_purchases(email);

ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.app_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stores ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.store_fees ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.products ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payment_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.kit_purchases ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.trial_registry ENABLE ROW LEVEL SECURITY;

INSERT INTO public.app_settings (key, value)
VALUES ('grace_days', '3')
ON CONFLICT (key) DO NOTHING;
