-- The inflow sorter's decisions on inbox items roll out per company under
-- the key inflow_sorter (INFLOW_SORTER_COMPANY_IDS, named companies only):
-- for a company switched on, the decision is written on each item as its
-- reading lands (src/lib/operations/inbox-sort.ts), an exact reminder or copy
-- is linked to its supplier invoice, a letter to handle becomes a task in Att
-- göra, and the lists read those columns. A company switched off gets nothing
-- written, and every list reads as before.
--
-- Redefines the key CHECK with the keys src/lib/company-features/registry.ts
-- names: every key of the latest redefinition (20261217134319, which added
-- income_tax_filing) and inflow_sorter. tests/pg/company-features.pg.test.ts
-- keeps the two lists equal.
-- The table is read only by the server's service role, once a minute, so the
-- brief lock the constraint swap takes is waited for at most 5 s.

SELECT set_config('lock_timeout', '5s', true);

-- One statement, so the old check is never dropped without the new one,
-- whether or not the runner wraps the file in a transaction.
ALTER TABLE public.company_features
  DROP CONSTRAINT company_features_feature_key_check,
  ADD CONSTRAINT company_features_feature_key_check CHECK (feature_key IN (
    'bolaget',
    'bolaget_registers',
    'company_questions',
    'question_reply_reader',
    'arkiv',
    'arkiv_brain',
    'agents_page',
    'agent_picture',
    'assistant_chat',
    'support_assistant',
    'inkorg_v2',
    'booking_screen',
    'att_gora_list',
    'booking_precedent',
    'salary_extra_runs',
    'autogiro',
    'digital_mailbox',
    'google_mail_connect',
    'mail_reader',
    'inflow_sorter',
    'receipt_hunt',
    'signing',
    'signing_arsredovisning',
    'annual_report_flow',
    'k3_arsredovisning',
    'income_tax_filing',
    'open_payments',
    'open_payments_cross_border',
    'open_payments_reading',
    'open_payments_uncovered_banks',
    'collections_pilot',
    'inbox_supplier_invoice_proposals',
    'supplier_payment_auto_book'
  ));
