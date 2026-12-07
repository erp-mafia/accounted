-- Peppol is an add-on to the paid plan for a company that never had it.
-- pg-test: skip (a column, a backfill and three CHECK lists that only grow; no trigger, function or policy changes)
--
-- WHAT CHANGES
-- ------------
-- 1. peppol_access.included_in_plan: true when Peppol is part of the
--    company's plan, false when it is the add-on (the usage kind
--    peppol_addon, priced in src/lib/usage/kinds.ts). Every row that was
--    ever switched on (enabled_at set) is part of the plan: those companies
--    keep Peppol as they have it. A row switched on from now is the add-on,
--    unless an operator sets the column.
-- 2. peppol_addon joins the usage kinds of usage_consents,
--    usage_statements and usage_requests. An operator opens the add-on for
--    a company by writing its usage_consents row (src/lib/usage/consent.ts);
--    the plan rule (src/lib/invoices/peppol-plan-rule.ts) switches Peppol on
--    once that row is open and the company pays.
--
-- Each CHECK only grows: the list 20261102204343 wrote plus the new kind,
-- so no stored row can fail it. The tables are small.

SELECT set_config('lock_timeout', '5s', true);

-- =============================================================================
-- 1. Part of the plan, or the add-on
-- =============================================================================
ALTER TABLE public.peppol_access
  ADD COLUMN IF NOT EXISTS included_in_plan boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.peppol_access.included_in_plan IS
  'True when Peppol is part of the company''s plan (every company that had Peppol switched on before migration 20261207190000); false when it is the add-on, usage kind peppol_addon, opened by an operator in usage_consents.';

UPDATE public.peppol_access a
SET included_in_plan = true
WHERE a.enabled_at IS NOT NULL
  AND a.included_in_plan = false
  AND NOT EXISTS (
    SELECT 1 FROM public.company_migration_resets m WHERE m.source_company_id = a.company_id
  );

-- =============================================================================
-- 2. The usage kind
-- =============================================================================
ALTER TABLE public.usage_consents DROP CONSTRAINT usage_consents_kind_check;
ALTER TABLE public.usage_consents ADD CONSTRAINT usage_consents_kind_check
  CHECK (kind IN ('bank_payment', 'peppol_send', 'kivra_send', 'billo_send', 'signing', 'bank_account', 'ai_document', 'peppol_addon'));

ALTER TABLE public.usage_statements DROP CONSTRAINT usage_statements_kind_check;
ALTER TABLE public.usage_statements ADD CONSTRAINT usage_statements_kind_check
  CHECK (kind IN ('bank_payment', 'peppol_send', 'kivra_send', 'billo_send', 'signing', 'bank_account', 'ai_document', 'peppol_addon'));

ALTER TABLE public.usage_requests DROP CONSTRAINT usage_requests_kind_check;
ALTER TABLE public.usage_requests ADD CONSTRAINT usage_requests_kind_check
  CHECK (kind IN ('bank_payment', 'peppol_send', 'kivra_send', 'billo_send', 'signing', 'bank_account', 'ai_document', 'peppol_addon'));

NOTIFY pgrst, 'reload schema';
