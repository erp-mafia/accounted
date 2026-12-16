-- Reading a company's connected Gmail mailboxes on a schedule rolls out per
-- company under the key mail_reader (MAIL_READER_COMPANY_IDS): the mail
-- reader cron (src/extensions/general/mail/lib/mail-reader.ts) reads only the
-- mailboxes of a company switched on here or named in the variable, and
-- nothing at all while no company is. The variable takes named companies
-- only; an enabled row adds a company, as for every other key.
--
-- Redefines the key CHECK with the keys src/lib/company-features/registry.ts
-- names: every key of the latest redefinition (20261216201000, which added
-- att_gora_list) and mail_reader. tests/pg/company-features.pg.test.ts keeps
-- the two lists equal.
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
    'receipt_hunt',
    'signing',
    'signing_arsredovisning',
    'annual_report_flow',
    'k3_arsredovisning',
    'open_payments',
    'open_payments_cross_border',
    'open_payments_reading',
    'open_payments_uncovered_banks',
    'collections_pilot',
    'inbox_supplier_invoice_proposals',
    'supplier_payment_auto_book'
  ));
