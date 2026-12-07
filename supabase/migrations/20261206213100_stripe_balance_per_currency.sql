-- The Stripe balance per currency: a Stripe account can hold balances in
-- several currencies (USD, EUR, ...), and Stripe states each balance
-- transaction in its balance's currency with no kronor value. A cash account
-- has one currency, so the feed kept only the SEK rows and left the rest out.
--
-- The feed now gives each other currency a cash account of its own in that
-- currency (lib/cash-accounts/provider-balance.ts), marked with the provider
-- like the SEK balance, so it finds that account again wherever it books.
-- The mark is therefore one per provider, currency and company instead of
-- one per provider and company. The index keeps its name: the ledger change
-- recognises a lost race on it by that name (lib/cash-accounts/ledger-change.ts).
--
-- cash_accounts is a small table (a handful of rows per company), so the
-- index is rebuilt in place.

DROP INDEX IF EXISTS public.cash_accounts_one_balance_per_provider;

CREATE UNIQUE INDEX cash_accounts_one_balance_per_provider
  ON public.cash_accounts (company_id, payment_provider, currency)
  WHERE payment_provider IS NOT NULL;

COMMENT ON COLUMN public.cash_accounts.payment_provider IS
  'The payment provider whose balance this account is (stripe), one account per provider, currency and company; null otherwise. The Stripe feed binds its rows in each currency to the account marked for that currency, and its SEK rows to the account on 1686 while none is marked in SEK.';
