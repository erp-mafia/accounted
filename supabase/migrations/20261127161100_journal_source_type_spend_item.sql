-- journal_entries.source_type: add 'spend_item', the verifikat of one
-- expense from a company card or spend platform (a card purchase, a fee, a
-- refund, an utlägg or its reimbursement), booked from spend_items by
-- lib/spend/book-item.ts with the receipt attached.
--
-- Rebuilt from 20261109170200_tax_account_source_type.sql (the latest
-- definition); the only change is the appended value. The TS union
-- (JournalEntrySourceType) and the Zod schema (JournalEntrySourceTypeSchema)
-- gain the value in the same change.
--
-- Added NOT VALID here and validated in 20261127161101: journal_entries is
-- millions of rows, and a validation inside this transaction would scan them
-- all under the ACCESS EXCLUSIVE lock the ALTER takes, so every verifikat
-- read and write would wait for the scan. Here the lock covers only the
-- catalog change, and the lock timeout fails the migration instead of
-- queueing every reader behind a long transaction. New rows are checked from
-- this commit on. The live-verifikat index follows in 20261127161102, built
-- CONCURRENTLY.
--
-- pg-test: covered-by src/lib/bookkeeping/__tests__/source-type-constraint.pg.test.ts and tests/pg/spend-expenses.pg.test.ts

SELECT set_config('lock_timeout', '5s', true);

ALTER TABLE public.journal_entries
  DROP CONSTRAINT IF EXISTS journal_entries_source_type_check;

ALTER TABLE public.journal_entries
  ADD CONSTRAINT journal_entries_source_type_check
  CHECK (source_type IN (
    'manual', 'bank_transaction', 'invoice_created',
    'invoice_paid', 'invoice_cash_payment', 'credit_note', 'salary_payment',
    'opening_balance', 'year_end',
    'storno', 'correction', 'import', 'system',
    'inbox_item',
    'supplier_invoice_registered', 'supplier_invoice_paid',
    'supplier_invoice_cash_payment', 'supplier_credit_note',
    'currency_revaluation',
    'supplier_invoice_privately_paid',
    'reminder_fee',
    'accrual',
    'result_appropriation',
    'rot_rut_payout',
    'vat_settlement',
    'stripe_payout',
    'webshop_order',
    'expense_claim',
    'expense_payout',
    'rot_rut_reclaim',
    'pos_daily_sales',
    'rot_rut_reclassification',
    'collection_settlement',
    'customer_loss',
    'counterparty_setoff',
    'tax_account',
    'spend_item'
  )) NOT VALID;

NOTIFY pgrst, 'reload schema';
