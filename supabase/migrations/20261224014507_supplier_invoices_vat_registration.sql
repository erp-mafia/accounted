-- supplier_invoices.vat_registration_id: the VAT registration a purchase is
-- reported under, when that is one in another country (vat_registrations,
-- 20261223161507).
-- pg-test: tests/pg/supplier-invoices-vat-registration.pg.test.ts
--
-- WHY
-- ---
-- A company registered for VAT in the Netherlands deducts Dutch VAT in the
-- Dutch return, and accounts there for the VAT on goods it buys into the
-- country. That VAT has no place in the Swedish return, and is no cost.
--
-- WHAT
-- ----
-- 1. supplier_invoices.vat_registration_id. NULL: the Swedish number, as every
--    supplier invoice was before.
-- 2. supplier_invoices.registration_purchase: which kind of purchase it is in
--    that country, which decides where its return shows it.
--      local_vat             the supplier (or Customs) charged the country's
--                            VAT; it is deducted
--      local_reverse_charge  bought in the country, the buyer owes the VAT
--      eu_acquisition        goods brought in from another EU country, Sweden
--                            included; the buyer owes the VAT
--      import                goods brought in from outside the EU, with the VAT
--                            accounted for on the return instead of at Customs
-- 3. supplier_invoice_items.vat_account and self_assessed_vat_account: the
--    accounts the row's deductible VAT is debited on and the VAT the company
--    itself owes is credited on. Frozen on the row, so the verifikat, a credit
--    note and the report name the country without asking the registration.
-- 4. vat_treatment 'foreign_registration' goes with a registration and never
--    with Swedish reverse charge. A writer that copies the header without the
--    registration is refused instead of deducting the VAT in Sweden.
--
-- vat_rate (the VAT the supplier charged) and reverse_charge_rate (the VAT the
-- company assesses itself) keep their meaning and hold the local rate.
--
-- ROLLING DEPLOY: the code that runs before this one names no new column, and
-- a NULL reads as the Swedish number.
--
-- The constraints are added NOT VALID and validated in 20261224014523, and the
-- index is built in 20261224014541. The job fails after three seconds instead
-- of queueing reads behind a long transaction.
SELECT set_config('lock_timeout', '3s', true);

ALTER TABLE public.supplier_invoices
  ADD COLUMN vat_registration_id uuid,
  ADD COLUMN registration_purchase text;

ALTER TABLE public.supplier_invoices
  -- NO ACTION: a registration is archived, never deleted, once a purchase names it.
  ADD CONSTRAINT supplier_invoices_vat_registration_fkey
    FOREIGN KEY (vat_registration_id, company_id)
    REFERENCES public.vat_registrations (id, company_id) NOT VALID,
  ADD CONSTRAINT supplier_invoices_registration_purchase_check
    CHECK (registration_purchase IN ('local_vat', 'local_reverse_charge', 'eu_acquisition', 'import')) NOT VALID,
  ADD CONSTRAINT supplier_invoices_vat_registration_check
    CHECK (
      CASE
        WHEN vat_registration_id IS NULL
          THEN registration_purchase IS NULL AND vat_treatment <> 'foreign_registration'
        ELSE registration_purchase IS NOT NULL
          AND vat_treatment = 'foreign_registration'
          AND NOT reverse_charge
          AND reverse_charge_kind IS NULL
          AND NOT is_self_billed
      END
    ) NOT VALID;

ALTER TABLE public.supplier_invoice_items
  ADD COLUMN vat_account text,
  ADD COLUMN self_assessed_vat_account text;

ALTER TABLE public.supplier_invoice_items
  -- The accounts a registration can have for VAT (vat_registration_accounts_class_check).
  ADD CONSTRAINT supplier_invoice_items_vat_accounts_check
    CHECK (
      (vat_account IS NULL OR (vat_account ~ '^26[5-9][0-9]+$' AND vat_account NOT IN ('2650', '2670')))
      AND (self_assessed_vat_account IS NULL
           OR (self_assessed_vat_account ~ '^26[5-9][0-9]+$' AND self_assessed_vat_account NOT IN ('2650', '2670')))
    ) NOT VALID,
  -- A Swedish row keeps the three Swedish rates; any rate needs a local account beside it.
  DROP CONSTRAINT supplier_invoice_items_reverse_charge_rate_check,
  ADD CONSTRAINT supplier_invoice_items_reverse_charge_rate_check
    CHECK (
      reverse_charge_rate IS NULL
      OR reverse_charge_rate IN (0.06, 0.12, 0.25)
      OR (self_assessed_vat_account IS NOT NULL AND reverse_charge_rate > 0 AND reverse_charge_rate < 1)
    ) NOT VALID;

COMMENT ON COLUMN public.supplier_invoices.vat_registration_id IS
  'The VAT registration in another country this purchase is reported under (vat_registrations). NULL: the Swedish number. Goes with vat_treatment foreign_registration and never with reverse_charge.';
COMMENT ON COLUMN public.supplier_invoices.registration_purchase IS
  'The kind of purchase in that country: local_vat, local_reverse_charge, eu_acquisition or import. Set with vat_registration_id.';
COMMENT ON COLUMN public.supplier_invoice_items.vat_account IS
  'The account this row''s deductible VAT is debited on, on a purchase reported under a VAT registration in another country. NULL: no deductible VAT, or the Swedish input VAT account.';
COMMENT ON COLUMN public.supplier_invoice_items.self_assessed_vat_account IS
  'The account the VAT the company itself owes on this row is credited on (reverse_charge_rate of line_total), on a purchase reported under a VAT registration in another country.';

NOTIFY pgrst, 'reload schema';
