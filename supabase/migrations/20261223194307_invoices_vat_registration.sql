-- invoices.vat_registration_id: the VAT registration an invoice is made under,
-- when that is one in another country (vat_registrations, 20261223161507).
-- pg-test: tests/pg/invoices-vat-registration.pg.test.ts
--
-- WHY
-- ---
-- A company with stock in the Netherlands sells some goods from there and the
-- rest from Sweden, often to the same customer. The Dutch sales carry the
-- company's Dutch VAT number, Dutch VAT or the notice that the buyer accounts
-- for it, and belong in the Dutch return. So the registration is stated on
-- the invoice, never on the customer.
--
-- WHAT
-- ----
-- 1. invoices.vat_registration_id. NULL: the invoice is made under the Swedish
--    number, as every invoice was before.
-- 2. invoices.seller_vat_number: the number of that registration as the
--    invoice prints it. A draft follows the registration (trigger below); an
--    issued invoice keeps the number it was issued with.
-- 3. invoice_items.vat_account: the account the row's local VAT is booked on.
--    Frozen on the row like revenue_account, so the verifikat never falls back
--    to a Swedish VAT account.
-- 4. vat_treatment 'foreign_registration' goes with a registration and no
--    momsruta. A writer that copies the header without the registration is
--    refused instead of making a Swedish sale of it.
--
-- vat_treatment_override and delivery_country keep their vocabulary and are
-- read from the registration's country: standard is that country's VAT,
-- reverse_charge_domestic a sale there on which the buyer owes the VAT,
-- reverse_charge goods sent from there to another EU country, export goods
-- sent from there out of the EU.
--
-- ROLLING DEPLOY: the code that runs before this one names no new column, and
-- a NULL reads as the Swedish number.
--
-- The constraints are added NOT VALID and validated in 20261223194321, and the
-- index is built in 20261223194333, so nothing here reads the whole table
-- under the lock that stops reads. The job fails after three seconds instead
-- of queueing every invoice read behind a long transaction.
SELECT set_config('lock_timeout', '3s', true);

ALTER TABLE public.invoices
  ADD COLUMN vat_registration_id uuid,
  ADD COLUMN seller_vat_number text;

ALTER TABLE public.invoices
  -- NO ACTION: a registration is archived, never deleted, once an invoice names it.
  ADD CONSTRAINT invoices_vat_registration_fkey
    FOREIGN KEY (vat_registration_id, company_id)
    REFERENCES public.vat_registrations (id, company_id) NOT VALID,
  ADD CONSTRAINT invoices_vat_registration_check
    CHECK (
      CASE
        WHEN vat_registration_id IS NULL
          THEN vat_treatment IS DISTINCT FROM 'foreign_registration' AND seller_vat_number IS NULL
        ELSE vat_treatment IS NOT DISTINCT FROM 'foreign_registration'
          AND seller_vat_number IS NOT NULL
          AND moms_ruta IS NULL
      END
    ) NOT VALID;

ALTER TABLE public.invoice_items
  ADD COLUMN vat_account text,
  -- The accounts a registration can have for VAT (vat_registration_accounts_class_check).
  ADD CONSTRAINT invoice_items_vat_account_check
    CHECK (vat_account IS NULL OR (vat_account ~ '^26[5-9][0-9]+$' AND vat_account NOT IN ('2650', '2670'))) NOT VALID;

COMMENT ON COLUMN public.invoices.vat_registration_id IS
  'The VAT registration in another country this invoice is made under (vat_registrations). NULL: the Swedish number. Goes with vat_treatment foreign_registration and no momsruta.';
COMMENT ON COLUMN public.invoices.seller_vat_number IS
  'The seller''s VAT number as this invoice prints it, set with vat_registration_id. NULL: company_settings.vat_number. A draft follows the registration, an issued invoice keeps its own.';
COMMENT ON COLUMN public.invoice_items.vat_account IS
  'The account this row''s VAT is booked on, set on an invoice made under a VAT registration in another country. NULL: no VAT, or the Swedish output VAT account of the rate.';

-- A corrected VAT number reaches the drafts that print it. An issued invoice
-- is a document already sent and keeps the number it has.
CREATE FUNCTION public.vat_registration_number_reaches_drafts()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  UPDATE public.invoices i
     SET seller_vat_number = NEW.vat_number
   WHERE i.vat_registration_id = NEW.id
     AND i.company_id = NEW.company_id
     AND i.status = 'draft';
  RETURN NULL;
END;
$$;

CREATE TRIGGER vat_registration_number_reaches_drafts
  AFTER UPDATE OF vat_number ON public.vat_registrations
  FOR EACH ROW
  WHEN (NEW.vat_number IS DISTINCT FROM OLD.vat_number)
  EXECUTE FUNCTION public.vat_registration_number_reaches_drafts();

NOTIFY pgrst, 'reload schema';
