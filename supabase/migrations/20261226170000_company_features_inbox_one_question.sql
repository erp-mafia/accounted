-- One model question per arriving inbox document, deciding whose it is and
-- whether the company has it already, in place of the no-document, copy,
-- private and whose checks, per company under the key inbox_one_question
-- (INBOX_ONE_QUESTION_COMPANY_IDS, src/lib/operations/inbox-question.ts). A
-- company that is not switched on runs the four checks as before.
--
-- Redefines the key CHECK with the keys src/lib/company-features/registry.ts
-- names: every key of the latest redefinition (20261222180000, which added
-- linked_documents) and inbox_one_question. tests/pg/company-features.pg.test.ts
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
    'hem_next_step',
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
    'inbox_one_question'
  ));
