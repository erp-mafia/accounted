-- Hem as an overview, per company under the key hem_overview
-- (HEM_OVERVIEW_COMPANY_IDS, src/lib/env/hem-overview-switch.ts): what is
-- urgent, one row to the Inkorg, and blocks the person chooses. Off everywhere
-- until a row switches it on.
--
-- Redefines the key CHECK with the keys src/lib/company-features/registry.ts
-- names: every key of the latest redefinition (20261227100000, which added
-- inbox_recheck_open_mail) and hem_overview.
-- tests/pg/company-features.pg.test.ts keeps the two lists equal.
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
    'hem_next_step',
    'hem_overview',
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
    'supplier_payment_auto_book',
    'linked_documents',
    'inbox_one_question',
    'inbox_recheck_open_mail'
  ));
