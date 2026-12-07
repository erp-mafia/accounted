-- stripe_connections: only the server binds a Stripe account to a company and
-- activates the connection.
-- pg-test: tests/pg/stripe-connection-server-activation.pg.test.ts
--
-- WHY
-- ---
-- An active stripe_connections row is the proof that a company owns a Stripe
-- account. The server acts on it with the platform's own key: the nightly
-- balance sync (api/extensions/stripe/transactions/cron) and "Synka nu"
-- (POST /api/extensions/ext/stripe/sync) read the balance transactions of the
-- row's stripe_account_id and import them into the row's company, and the
-- invoice payment links are created on that account.
--
-- The proof comes from Stripe Connect OAuth: the shared partner callback
-- (lib/auth/partner-oauth-callback.ts) writes stripe_account_id and moves the
-- pending row to 'active', on the service role. The member policies on the
-- table still let any writer of a company do both through the Data API: insert
-- a row that is already 'active' with any account id, or set the id on a row
-- of their own. The one-active-per-account index includes livemode, so it does
-- not stop a second row for an account that is already connected elsewhere.
--
-- WHAT
-- ----
-- A trigger refuses, for an end-user session (JWT role anon or authenticated,
-- the same test as enforce_company_writer_role and the WooCommerce activation
-- guard, 20260907150000), a stripe_account_id on a new row, a changed
-- stripe_account_id, and moving a row into 'active'. The member writes the
-- app makes stay as they are: /connect stages a 'pending' row and supersedes
-- stale ones as 'error', the panel switches transaction_sync_enabled on an
-- active row, a backfill moves the cursor, and disconnect marks the row
-- 'revoked'. The service role, pg_cron, migrations and trigger cascades are
-- not end-user sessions and pass. A trigger rather than column privileges:
-- authenticated holds table-level INSERT/UPDATE, and a column-level REVOKE is
-- inert next to a table-level grant.

CREATE OR REPLACE FUNCTION public.stripe_connection_server_activation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF NOT public.jwt_caller_is_end_user() OR pg_trigger_depth() > 1 THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' AND NEW.stripe_account_id IS NOT NULL THEN
    RAISE EXCEPTION 'stripe_connections.stripe_account_id is written by the server only'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF TG_OP = 'UPDATE' AND NEW.stripe_account_id IS DISTINCT FROM OLD.stripe_account_id THEN
    RAISE EXCEPTION 'stripe_connections.stripe_account_id is written by the server only'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF NEW.status = 'active' AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'active') THEN
    RAISE EXCEPTION 'stripe_connections are activated by the server only'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS ab_stripe_connection_server_activation ON public.stripe_connections;
CREATE TRIGGER ab_stripe_connection_server_activation
  BEFORE INSERT OR UPDATE ON public.stripe_connections
  FOR EACH ROW EXECUTE FUNCTION public.stripe_connection_server_activation();
