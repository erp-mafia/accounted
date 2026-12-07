-- Several Stripe accounts per company.
-- pg-test: tests/pg/stripe-several-accounts.pg.test.ts
--
-- First merged as 20261207160000, a version the kontantmetod store-account
-- migration already held, so production refused it on the
-- schema_migrations key and never ran it. Renamed to 20261207190000 and
-- written to run on a database that already ran it under the old name
-- (a development or CI database): the column and the CHECK are added only
-- when missing, and both indexes were already dropped and remade.
--
-- WHY
-- ---
-- A company with one Stripe account per shop or line of business could
-- connect only one of them (stripe_connections_one_active_per_company) and
-- booked the rest by hand. Shopify and WooCommerce already take several
-- stores (20261206213000, 20260811073422).
--
-- A Stripe account's balance is a cash account of its own, one per currency,
-- marked with the provider (cash_accounts.payment_provider, 20261204141500,
-- 20261207030000). Two Stripe accounts must not share one: each pays out on
-- its own, and a shared account could never be reconciled against either.
--
-- WHAT
-- ----
-- 1. The one-active-connection-per-company limit falls. The other index stays:
--    a Stripe account is actively connected to at most one company per mode
--    (stripe_connections_account_active_uniq), which now also refuses the same
--    account twice in one company.
--
-- 2. cash_accounts.payment_provider_account names the provider account (the
--    acct_ id) whose balance a marked account is. The feed stamps every
--    balance account it makes. An account made before this has none: it is
--    the company's one Stripe account's, and connecting a second account
--    stamps those with the first account's id before the second becomes
--    active (lib/cash-accounts/provider-balance-read.ts).
--
-- 3. The one-balance-per-provider-and-currency index takes the account in:
--    one balance per provider account and currency. An unstamped one counts
--    as its own account (coalesce), so two unstamped balances in one currency
--    are still refused. The index keeps its name: the ledger change
--    recognises a lost race on it by that name.
--
-- A new column on an existing table: the table's grants and RLS cover it.
-- cash_accounts is a small table (a handful of rows per company), so the
-- index is rebuilt in place.

DROP INDEX IF EXISTS public.stripe_connections_one_active_per_company;

ALTER TABLE public.cash_accounts
  ADD COLUMN IF NOT EXISTS payment_provider_account text;

ALTER TABLE public.cash_accounts
  DROP CONSTRAINT IF EXISTS cash_accounts_provider_account_needs_provider;

ALTER TABLE public.cash_accounts
  ADD CONSTRAINT cash_accounts_provider_account_needs_provider
  CHECK (payment_provider_account IS NULL OR payment_provider IS NOT NULL);

DROP INDEX IF EXISTS public.cash_accounts_one_balance_per_provider;

CREATE UNIQUE INDEX cash_accounts_one_balance_per_provider
  ON public.cash_accounts (company_id, payment_provider, (coalesce(payment_provider_account, '')), currency)
  WHERE payment_provider IS NOT NULL;

COMMENT ON COLUMN public.cash_accounts.payment_provider_account IS
  'The provider account (Stripe acct_ id) whose balance this marked account is; null on a balance made while a company could connect one Stripe account, which is that account''s.';

NOTIFY pgrst, 'reload schema';
