-- A bank account's ledger account is where its transactions are booked from
-- then on, so changing it is a behandlingsregel change like enabled and
-- is_primary (BFNAR 2013:2 p. 9.16). audit_cash_accounts_routing
-- (20260921181008) logged those two only; it now logs ledger_account as well,
-- for a synced account moved by save_bank_account_selection and for one no
-- bank connection holds (lib/cash-accounts/ledger-change.ts) alike.
--
-- Same function, timing and table; only the condition grows. OR REPLACE swaps
-- the trigger in one statement, so no update goes unlogged in between.
--
-- pg-test: tests/pg/cash-accounts-routing-audit.pg.test.ts

CREATE OR REPLACE TRIGGER audit_cash_accounts_routing
  AFTER UPDATE ON public.cash_accounts
  FOR EACH ROW
  WHEN (
    OLD.enabled IS DISTINCT FROM NEW.enabled
    OR OLD.is_primary IS DISTINCT FROM NEW.is_primary
    OR OLD.ledger_account IS DISTINCT FROM NEW.ledger_account
  )
  EXECUTE FUNCTION public.audit_cash_account_routing();
