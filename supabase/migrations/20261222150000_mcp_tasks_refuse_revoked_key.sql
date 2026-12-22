-- pg-test: tests/pg/api-key-rotate.pg.test.ts
-- An MCP task is never created under a revoked key. A call that authenticated
-- with a key just before rotate_api_key committed could otherwise insert its
-- task after the handoff ran, under the old key, where the replacement can
-- neither read nor cancel it.
--
-- The key row is read FOR KEY SHARE, which rotate_api_key's FOR UPDATE on the
-- same row waits for and blocks: either the insert commits first and the
-- rotation's handoff (a later statement) moves the task, or the rotation
-- commits first and the insert sees the key revoked. The per-request
-- rate-limit update (FOR NO KEY UPDATE) does not conflict with it.
CREATE OR REPLACE FUNCTION public.mcp_tasks_refuse_revoked_key()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_revoked_at timestamptz;
BEGIN
  IF NEW.api_key_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT revoked_at INTO v_revoked_at
    FROM public.api_keys
   WHERE id = NEW.api_key_id
   FOR KEY SHARE;
  IF FOUND AND v_revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'api_key_revoked' USING ERRCODE = 'P0001',
      DETAIL = 'The key that started this call was rotated or revoked; call again with the current key.';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS mcp_tasks_refuse_revoked_key ON public.mcp_tasks;
CREATE TRIGGER mcp_tasks_refuse_revoked_key
  BEFORE INSERT ON public.mcp_tasks
  FOR EACH ROW EXECUTE FUNCTION public.mcp_tasks_refuse_revoked_key();
