-- bank_connections: only the server puts a bank account or an Enable Banking
-- session on a company's bank connection.
-- pg-test: tests/pg/bank-connection-accounts-server-only.pg.test.ts
--
-- WHY
-- ---
-- accounts_data lists the bank accounts a connection syncs, by the provider's
-- account uid. The sync reads each enabled account's transactions with the
-- platform's own credentials and imports them into the connection's company:
-- an Enable Banking account is read by its uid alone (GET
-- /accounts/{uid}/transactions carries no session, see
-- enable-banking/lib/session-sharing.ts), and the ingest route follows the uid
-- from accounts_data (resolve_bank_ingest_route).
--
-- The accounts come from the bank: the OAuth callback, session sharing and
-- the Open Payments finalisation write them on the service role. After that
-- a member session only changes the accounts already there (the account
-- picker's save_bank_account_selection checks the selection against the
-- stored uids; persist_bank_sync_result stamps the same uids). The member
-- policies still let a writer of a company insert a connection, or update
-- one, with any accounts_data and session_id through the Data API, and every
-- member can read a connection's uids. A uid copied from a company someone
-- belonged to would keep that company's bank feed flowing into their own after
-- they leave it.
--
-- WHAT
-- ----
-- A trigger refuses, for an end-user session (JWT role anon or authenticated,
-- the test enforce_company_writer_role uses), a connection row whose
-- accounts_data holds an account uid the row did not hold before (every uid
-- on an insert), and an Enable Banking session_id set or changed to a new
-- value. Open Payments keeps its member-session writes: the connect and the
-- restart of a consent store the consent id the server just created, and
-- bank_connections_open_payments_consent_key holds each consent to one row.
-- Clearing a session, the reconnect staging, the account picker and the sync
-- result keep working as before; the service role, pg_cron, migrations and
-- trigger cascades are not end-user sessions and pass.

CREATE OR REPLACE FUNCTION public.bank_connection_accounts_server_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_old_accounts jsonb := '[]'::jsonb;
BEGIN
  IF NOT public.jwt_caller_is_end_user() OR pg_trigger_depth() > 1 THEN
    RETURN NEW;
  END IF;

  IF NEW.session_id IS NOT NULL
     AND NEW.aggregator IS DISTINCT FROM 'open_payments'
     AND (TG_OP = 'INSERT' OR NEW.session_id IS DISTINCT FROM OLD.session_id) THEN
    RAISE EXCEPTION 'bank_connections.session_id is written by the server only'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF TG_OP = 'UPDATE' AND jsonb_typeof(OLD.accounts_data) = 'array' THEN
    v_old_accounts := OLD.accounts_data;
  END IF;

  IF jsonb_typeof(NEW.accounts_data) = 'array' AND EXISTS (
    SELECT 1
      FROM jsonb_array_elements(NEW.accounts_data) AS account
     WHERE NOT EXISTS (
       SELECT 1
         FROM jsonb_array_elements(v_old_accounts) AS known
        WHERE known->>'uid' IS NOT DISTINCT FROM account->>'uid'
     )
  ) THEN
    RAISE EXCEPTION 'bank_connections.accounts_data: a connection''s bank accounts are written by the server only'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS ab_bank_connection_accounts_server_only ON public.bank_connections;
CREATE TRIGGER ab_bank_connection_accounts_server_only
  BEFORE INSERT OR UPDATE ON public.bank_connections
  FOR EACH ROW EXECUTE FUNCTION public.bank_connection_accounts_server_only();
