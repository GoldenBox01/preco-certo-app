-- Remove índices redundantes: as chaves estrangeiras já criaram índices equivalentes.
DROP INDEX IF EXISTS public.idx_sessions_user_id;
DROP INDEX IF EXISTS public.idx_store_fees_user_id;
