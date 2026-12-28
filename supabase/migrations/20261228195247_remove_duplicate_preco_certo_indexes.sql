-- Remove índices redundantes com os índices de suporte já existentes.
DROP INDEX IF EXISTS public.idx_sessions_user_id;
DROP INDEX IF EXISTS public.idx_store_fees_user_id;
