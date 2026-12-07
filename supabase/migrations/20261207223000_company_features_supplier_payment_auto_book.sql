-- The exact OCR supplier payment auto-book
-- (SUPPLIER_PAYMENT_AUTO_BOOK_COMPANY_IDS) moves into company_features under
-- the key supplier_payment_auto_book. The environment list stays the
-- default; an enabled row adds a company, as for every other key.
--
-- Redefines the key CHECK with the keys src/lib/company-features/registry.ts
-- names; tests/pg/company-features.pg.test.ts keeps the two lists equal.
-- The table is read only by the server's service role, once a minute, so the
-- brief lock the constraint swap takes is waited for at most 5 s.

SELECT set_config('lock_timeout', '5s', true);

ALTER TABLE public.company_features
  DROP CONSTRAINT company_features_feature_key_check;

ALTER TABLE public.company_features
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
    'booking_precedent',
    'salary_extra_runs',
    'autogiro',
    'digital_mailbox',
    'google_mail_connect',
    'receipt_hunt',
    'signing',
    'signing_arsredovisning',
    'open_payments',
    'open_payments_cross_border',
    'open_payments_reading',
    'open_payments_uncovered_banks',
    'collections_pilot',
    'inbox_supplier_invoice_proposals',
    'supplier_payment_auto_book'
  ));
