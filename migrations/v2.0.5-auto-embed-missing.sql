-- ============================================================
-- v2.0.5 — embed memories that arrive or change without an embedding
--
-- Writers that insert straight into open_brain (SQL/REST) skip the embedding step, so
-- their rows are invisible to semantic search. Editing content directly leaves the old
-- vector describing the old text. "embedding IS NULL" is the work queue:
--   1. Changing content without supplying a new embedding clears the stale one.
--   2. A cron job calls the embed-missing Edge Function while eligible rows are NULL.
--   3. An embedding-only update no longer bumps updated_at.
--
-- Requires: the embed-missing function deployed, pg_net, pg_cron, and the vault secrets
-- edge_functions_base_url / edge_functions_bearer. Idempotent.
--
-- Rollback:
--   SELECT cron.unschedule('open_brain_embed_missing');
--   SELECT cron.unschedule('open_brain_embed_check');
--   DROP FUNCTION public.open_brain_embed_missing();
--   DROP TRIGGER trg_open_brain_clear_stale_embedding ON public.open_brain;
--   DROP FUNCTION public.open_brain_clear_stale_embedding();
--   and recreate trg_open_brain_updated_at without its WHEN clause.
-- ============================================================

BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public.open_brain_clear_stale_embedding()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'public'
AS $function$
BEGIN
  NEW.embedding := NULL;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trg_open_brain_clear_stale_embedding ON public.open_brain;
CREATE TRIGGER trg_open_brain_clear_stale_embedding
  BEFORE UPDATE ON public.open_brain
  FOR EACH ROW
  WHEN (OLD.content IS DISTINCT FROM NEW.content
        AND OLD.embedding IS NOT DISTINCT FROM NEW.embedding)
  EXECUTE FUNCTION public.open_brain_clear_stale_embedding();

-- Same behaviour as before, except when the embedding is the only column that changed.
DROP TRIGGER IF EXISTS trg_open_brain_updated_at ON public.open_brain;
CREATE TRIGGER trg_open_brain_updated_at
  BEFORE UPDATE ON public.open_brain
  FOR EACH ROW
  WHEN (OLD.embedding IS NOT DISTINCT FROM NEW.embedding
        OR (to_jsonb(OLD) - 'embedding') IS DISTINCT FROM (to_jsonb(NEW) - 'embedding'))
  EXECUTE FUNCTION public.set_updated_at();

-- Calls the Edge Function only when there is work. The row filter mirrors embed-missing.
CREATE OR REPLACE FUNCTION public.open_brain_embed_missing()
RETURNS bigint
LANGUAGE plpgsql
SET search_path TO 'public'
AS $function$
DECLARE
  v_base_url text;
  v_bearer   text;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.open_brain
    WHERE embedding IS NULL
      AND coalesce(source, '') NOT IN ('pipeline_trigger', 'task_trigger')
      AND valid_to IS NULL AND superseded_by IS NULL
      AND btrim(content) <> ''
  ) THEN
    RETURN NULL;
  END IF;

  SELECT decrypted_secret INTO v_base_url FROM vault.decrypted_secrets WHERE name = 'edge_functions_base_url';
  SELECT decrypted_secret INTO v_bearer   FROM vault.decrypted_secrets WHERE name = 'edge_functions_bearer';
  IF v_base_url IS NULL OR v_bearer IS NULL THEN
    RAISE EXCEPTION 'open_brain_embed_missing: vault secrets missing'; -- marks the cron run failed
  END IF;

  RETURN net.http_post(
    url     := v_base_url || '/embed-missing',
    body    := '{}'::jsonb,
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || v_bearer,
      'apikey', v_bearer
    ),
    timeout_milliseconds := 90000
  );
END;
$function$;

-- Cron runs as postgres (the owner); nobody else needs these (ADR-032 three-revoke).
REVOKE ALL ON FUNCTION public.open_brain_embed_missing()         FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.open_brain_clear_stale_embedding() FROM PUBLIC, anon, authenticated;

SELECT cron.schedule('open_brain_embed_missing', '*/2 * * * *', 'SELECT public.open_brain_embed_missing();');

-- pg_net is fire-and-forget, so the job above succeeds even if every embed call fails.
-- This hourly check fails visibly in cron.job_run_details when a row has waited over an hour.
SELECT cron.schedule('open_brain_embed_check', '7 * * * *', $job$
DO $do$
DECLARE v_ids text;
BEGIN
  SELECT string_agg(id::text, ', ') INTO v_ids FROM public.open_brain
  WHERE embedding IS NULL
    AND coalesce(source, '') NOT IN ('pipeline_trigger', 'task_trigger')
    AND valid_to IS NULL AND superseded_by IS NULL
    AND btrim(content) <> ''
    AND greatest(created_at, updated_at) < now() - interval '1 hour';
  IF v_ids IS NOT NULL THEN
    RAISE EXCEPTION 'open_brain rows waiting over 1h for an embedding: %', v_ids;
  END IF;
END $do$;
$job$);

COMMIT;

-- ── Smoke test ──────────────────────────────────────────────
-- Rows still waiting (expect 0 a few minutes after any write):
--   SELECT count(*) FROM open_brain WHERE embedding IS NULL AND valid_to IS NULL
--     AND superseded_by IS NULL AND coalesce(source,'') NOT IN ('pipeline_trigger','task_trigger');
