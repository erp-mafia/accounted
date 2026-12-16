-- Nyehandel store connections: per-company API credentials for the order and
-- refund feed (src/extensions/general/nyehandel).
--
-- The store's owner creates an API integration in Nyehandel and enters its
-- client id and secret together with the store's X-Identifier. The server
-- proves with one read that the three belong together and then stores the id
-- and secret AES-256-GCM encrypted with a key of their own
-- (NYEHANDEL_CREDENTIALS_ENCRYPTION_KEY). There is no handshake, so there is
-- no pending state: a row exists only once it works.
--
-- Same protections as woocommerce_connections in its present form, stated
-- here in one place:
--   * members read their company's rows, all but the two credential columns
--     (column grants, as 20260929173432 gave the other connection tables);
--   * members never insert a row. They update the columns the shared feed
--     routes write on the caller's session (the nightly switch, the cursor a
--     backfill moves, disconnect), and no others: not the store, the company
--     or the person who connected it;
--   * viewers write nothing (aa_enforce_company_writer_role);
--   * only the server makes a connection active, since only the server has
--     verified the credentials (nyehandel_connections_activated_by_server);
--   * no DELETE: a connection is revoked and stays as the trail.
-- Like the other connection tables it has no write_audit_log trigger, which
-- would copy the ciphertext into audit_log; connect and disconnect emit
-- events.
--
-- A company may connect several stores. One store is actively connected to at
-- most one company: two would book the same orders twice.
--
-- pg-test: tests/pg/nyehandel-connections.pg.test.ts

CREATE TABLE public.nyehandel_connections (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id               uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  user_id                  uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  -- X-Identifier, lower-cased and trimmed: the store scope frozen into
  -- webshop_orders.external_id, and a request header.
  store_identifier         text NOT NULL
                             CONSTRAINT nyehandel_connections_store_identifier_check
                             CHECK (store_identifier ~ '^[a-z0-9][a-z0-9._-]{0,99}$'),
  client_id_encrypted      text,
  client_secret_encrypted  text,
  status                   text NOT NULL
                             CONSTRAINT nyehandel_connections_status_check
                             CHECK (status IN ('active', 'revoked')),
  -- The nightly feed; the manual sync button ignores it.
  transaction_sync_enabled boolean NOT NULL DEFAULT false,
  -- Every order updated up to this moment has been read.
  last_order_synced_at     timestamptz,
  -- Where a run stopped inside a slice of the window: { from, through,
  -- after_id } (lib/order-sync.ts). NULL when the last run read to the end.
  sync_resume              jsonb
                             CONSTRAINT nyehandel_connections_sync_resume_check
                             CHECK (sync_resume IS NULL OR jsonb_typeof(sync_resume) = 'object'),
  -- Where the pass for late refunds and payments stopped: the last order id it
  -- read. NULL when it last read its whole window. Written by the server only.
  late_pass_after_id       bigint,
  error_message            text,
  connected_at             timestamptz,
  disconnected_at          timestamptz,
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT nyehandel_connections_active_has_credentials
    CHECK (status <> 'active' OR (client_id_encrypted IS NOT NULL AND client_secret_encrypted IS NOT NULL))
);

COMMENT ON TABLE public.nyehandel_connections IS
  'Nyehandel store connections per company. Client id and secret stored AES-256-GCM encrypted; decryption requires the server-side NYEHANDEL_CREDENTIALS_ENCRYPTION_KEY. Revoked, never deleted.';

CREATE UNIQUE INDEX nyehandel_connections_store_active_uniq
  ON public.nyehandel_connections (store_identifier) WHERE (status = 'active');

CREATE INDEX idx_nyehandel_connections_company_id
  ON public.nyehandel_connections (company_id);

ALTER TABLE public.nyehandel_connections ENABLE ROW LEVEL SECURITY;

CREATE POLICY "members read nyehandel_connections"
  ON public.nyehandel_connections FOR SELECT
  USING (company_id IN (SELECT public.user_company_ids()));

CREATE POLICY "members update nyehandel_connections"
  ON public.nyehandel_connections FOR UPDATE
  USING (company_id IN (SELECT public.user_company_ids()))
  WITH CHECK (company_id IN (SELECT public.user_company_ids()));

REVOKE ALL ON TABLE public.nyehandel_connections FROM PUBLIC, anon, authenticated;
GRANT SELECT (
  id, company_id, user_id, store_identifier, status, transaction_sync_enabled,
  last_order_synced_at, sync_resume, late_pass_after_id, error_message,
  connected_at, disconnected_at, created_at, updated_at
) ON public.nyehandel_connections TO authenticated;
GRANT UPDATE (
  status, transaction_sync_enabled, last_order_synced_at, sync_resume,
  error_message, client_id_encrypted, client_secret_encrypted, disconnected_at
) ON public.nyehandel_connections TO authenticated;
GRANT ALL ON TABLE public.nyehandel_connections TO service_role;

CREATE TRIGGER aa_enforce_company_writer_role
  BEFORE INSERT OR UPDATE OR DELETE ON public.nyehandel_connections
  FOR EACH ROW EXECUTE FUNCTION public.enforce_company_writer_role();

-- A trigger and not a grant: members must be able to move status away from
-- 'active' (disconnect), and a column privilege cannot tell the direction.
CREATE FUNCTION public.nyehandel_connections_activated_by_server()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF public.jwt_caller_is_end_user()
     AND NEW.status = 'active'
     AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'active') THEN
    RAISE EXCEPTION 'nyehandel_connections are activated by the server only'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.nyehandel_connections_activated_by_server() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER ab_nyehandel_connections_activated_by_server
  BEFORE INSERT OR UPDATE ON public.nyehandel_connections
  FOR EACH ROW EXECUTE FUNCTION public.nyehandel_connections_activated_by_server();

CREATE TRIGGER set_updated_at_nyehandel_connections
  BEFORE UPDATE ON public.nyehandel_connections
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

NOTIFY pgrst, 'reload schema';
