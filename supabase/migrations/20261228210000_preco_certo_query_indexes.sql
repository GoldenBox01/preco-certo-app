-- Índices de apoio às consultas mais frequentes do PREÇO CERTO.
CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON public.sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_store_fees_user_id ON public.store_fees(user_id);
CREATE INDEX IF NOT EXISTS idx_products_user_id_nome ON public.products(user_id, nome);
CREATE INDEX IF NOT EXISTS idx_payment_events_user_id_received ON public.payment_events(user_id, received_at DESC);
CREATE INDEX IF NOT EXISTS idx_kit_purchases_email_pending ON public.kit_purchases(email, purchased_at)
  WHERE claimed_user_id IS NULL AND status = 'aprovada';
