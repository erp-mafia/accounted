-- Keep the reference-only Northmill switch after upstream's
-- inbox_recheck_open_mail migration (20261227100000), which redefines the key
-- CHECK from core's registry and so drops northmill_payments.
-- The same list as 20261227100000 plus northmill_payments.

SELECT set_config('lock_timeout', '5s', true);

ALTER TABLE public.company_features
  DROP CONSTRAINT company_features_feature_key_check,
  ADD CONSTRAINT company_features_feature_key_check CHECK (feature_key IN (
    'northmill_payments',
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
    'inbox_one_question',
    'inbox_recheck_open_mail'
  ));
