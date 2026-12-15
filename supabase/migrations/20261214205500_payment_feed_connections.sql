-- Payment feeds: a company's connections to payment providers that deliver
-- the transactions on a balance the provider keeps for the company, the
-- provider's payouts to the company's bank, or both.
--
-- The provider integration lives in Accounted Connect (the `payment-feeds`
-- family of packages/connect-contract): this ledger holds the connection and
-- what it has read so far, Connect holds the credentials the company entered
-- and relays one window of transactions or payouts at a time. Nothing here
-- names a provider; `provider` is the slug Connect returned.
--
-- payment_feed_connections: one row per connected merchant. The credentials
-- never reach this table. The handle Connect returned is secret-free by
-- contract but is withheld from members anyway (column grants): only the
-- server presents it. Members read; every write goes through the service
-- role after the route authorised the user, so no member write policy exists
-- and no writer-role gate is needed. Disconnecting ends the row (status
-- 'disconnected', ended_at) and keeps it. An ended row keeps its handle only
-- while the end at Connect is still owed.
--
-- What a connection delivers lands in tables that exist: balance rows in
-- transactions, bound to the cash account a person chose per provider
-- account (`settings`), and payouts in webshop_payouts. `cursors` is how far
-- each of them has been read.
--
-- pg-test: tests/pg/payment-feed-connections.pg.test.ts

BEGIN;

CREATE TABLE public.payment_feed_connections (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id        uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  -- Connect's provider slug and the name it gave, kept for when Connect is down.
  provider          text NOT NULL CHECK (provider ~ '^[a-z][a-z0-9-]{0,63}$'),
  provider_name     text NOT NULL CHECK (length(btrim(provider_name)) BETWEEN 1 AND 80),
  -- Provider code lives only in Connect: there is no direct route.
  route             text NOT NULL DEFAULT 'connect' CHECK (route = 'connect'),
  -- The provider's own, non-secret id of the connected merchant, and its name.
  merchant_ref      text NOT NULL CHECK (length(btrim(merchant_ref)) BETWEEN 1 AND 128),
  merchant_name     text CHECK (merchant_name IS NULL OR length(btrim(merchant_name)) BETWEEN 1 AND 200),
  -- What the connection delivers.
  feeds             text[] NOT NULL
                      CHECK (cardinality(feeds) BETWEEN 1 AND 2 AND feeds <@ ARRAY['transactions', 'payouts']::text[]),
  -- The balances Connect listed at connect: [{ ref, currency, name }].
  accounts          jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(accounts) = 'array'),
  connection_handle text CHECK (connection_handle IS NULL OR length(connection_handle) BETWEEN 16 AND 256),
  -- reconnect_required: the provider refuses the stored credentials; nothing
  -- is read until a person connects again.
  status            text NOT NULL DEFAULT 'active'
                      CHECK (status IN ('active', 'reconnect_required', 'disconnected')),
  health            text NOT NULL DEFAULT 'ok'
                      CHECK (health IN ('ok', 'degraded', 'action_required')),
  -- The error code behind a degraded or action_required health.
  health_code       text,
  next_run_at       timestamptz NOT NULL DEFAULT now(),
  -- Run claim: the run that holds the connection sets it; the cron and a
  -- person's "Hämta nu" never read the same connection at once.
  lease_until       timestamptz NOT NULL DEFAULT 'epoch',
  last_success_at   timestamptz,
  last_error_code   text,
  last_error_at     timestamptz,
  failures_in_row   integer NOT NULL DEFAULT 0 CHECK (failures_in_row >= 0),
  -- A person's choices: the cash account and first day per provider account,
  -- the first day of payouts (lib/webshop-orders/payment-feeds/settings.ts).
  settings          jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(settings) = 'object'),
  -- How far each feed has been read; written by the run that holds the lease.
  cursors           jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(cursors) = 'object'),
  created_by        uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  ended_by          uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  ended_at          timestamptz,
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT payment_feed_connections_ended_iff_disconnected
    CHECK ((status = 'disconnected') = (ended_at IS NOT NULL)),
  CONSTRAINT payment_feed_connections_live_has_handle
    CHECK (status = 'disconnected' OR connection_handle IS NOT NULL)
);

COMMENT ON TABLE public.payment_feed_connections IS
  'Payment providers a company has connected through Accounted Connect (payment-feeds family): balance transactions and payouts. Ended, never deleted.';

CREATE UNIQUE INDEX payment_feed_connections_one_live_per_merchant
  ON public.payment_feed_connections (company_id, provider, merchant_ref)
  WHERE status <> 'disconnected';

CREATE INDEX payment_feed_connections_due
  ON public.payment_feed_connections (next_run_at)
  WHERE status = 'active';

-- Ended rows whose end at Connect is still owed.
CREATE INDEX payment_feed_connections_owed_end
  ON public.payment_feed_connections (next_run_at)
  WHERE status = 'disconnected' AND connection_handle IS NOT NULL;

CREATE INDEX payment_feed_connections_company
  ON public.payment_feed_connections (company_id);

CREATE TRIGGER set_updated_at_payment_feed_connections
  BEFORE UPDATE ON public.payment_feed_connections
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

ALTER TABLE public.payment_feed_connections ENABLE ROW LEVEL SECURITY;

CREATE POLICY "members read payment_feed_connections"
  ON public.payment_feed_connections FOR SELECT
  USING (company_id IN (SELECT public.user_company_ids()));

REVOKE ALL ON TABLE public.payment_feed_connections FROM PUBLIC, anon, authenticated;
GRANT SELECT (
  id, company_id, provider, provider_name, route, merchant_ref, merchant_name,
  feeds, accounts, status, health, health_code, next_run_at, lease_until,
  last_success_at, last_error_code, last_error_at, failures_in_row, settings, cursors,
  created_by, created_at, ended_by, ended_at, updated_at
) ON public.payment_feed_connections TO authenticated;
GRANT ALL ON TABLE public.payment_feed_connections TO service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';
