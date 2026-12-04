-- The Stripe balance is a cash account the Stripe feed creates and binds its
-- rows to. The feed found that account by its ledger account, 1686, so the
-- balance could never book anywhere else: a company that has always kept
-- Stripe on an account of its own (a 19xx number its earlier system used)
-- got the balance split over two accounts, and moving the row would only
-- have made the next sync create a new one on 1686.
--
-- payment_provider names the provider whose balance a cash account is, so
-- the feed finds its account wherever it books. Written by the ledger change
-- that moves the account (lib/cash-accounts/ledger-change.ts), in the same
-- UPDATE as the new ledger account. Null on every other account; a Stripe
-- balance that was never moved is still found on 1686
-- (lib/cash-accounts/provider-balance.ts). One per provider and company.
--
-- A provider's balance is never a bank connection's account: the bank
-- picker takes over a manual row with no IBAN on the number it is given
-- (promote_psd2_cash_account), and it must not take over the Stripe balance
-- and bind a bank's rows to it. Such a save is refused instead.
--
-- A new column on an existing table: the table's grants and RLS cover it.

ALTER TABLE public.cash_accounts
  ADD COLUMN payment_provider text
  CONSTRAINT cash_accounts_payment_provider_check CHECK (payment_provider IN ('stripe'));

ALTER TABLE public.cash_accounts
  ADD CONSTRAINT cash_accounts_provider_balance_not_bank_connected
  CHECK (payment_provider IS NULL OR bank_connection_id IS NULL);

CREATE UNIQUE INDEX cash_accounts_one_balance_per_provider
  ON public.cash_accounts (company_id, payment_provider)
  WHERE payment_provider IS NOT NULL;

COMMENT ON COLUMN public.cash_accounts.payment_provider IS
  'The payment provider whose balance this account is (stripe), set when its ledger account is changed; null otherwise. The Stripe feed binds its rows to this account wherever it books, and to the account on 1686 while none is marked.';
