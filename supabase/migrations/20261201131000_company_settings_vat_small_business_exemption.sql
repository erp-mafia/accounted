-- Whether the company applies the small-business exemption of
-- mervärdesskattelagen (2023:200) 18 kap.: its supplies within Sweden are
-- exempt from VAT while its turnover stays within 18 kap. 4 §. Read only when
-- the company is not VAT-registered (vat_registered false); a registered
-- company never applies it.
--
-- It decides the VAT notice its invoices to a buyer in Sweden carry
-- (lib/invoices/small-business-exemption.ts, deriveInvoiceVatHeader): the
-- reference to 18 kap. 4 § that ML 17 kap. 24 § p.13 and 28 § p.6 ask for.
-- Default false: the invoices keep the generic line that the company is not
-- VAT-registered.
--
-- A registered company never has it on (vat_registered true or unknown, as
-- the application reads it): the row's trigger turns it off whoever writes,
-- so two settings saves that cross (one registering, one turning the
-- exemption on) cannot leave both on. updateCompanySettings applies the same
-- rule before it writes.
--
-- pg-test: tests/pg/company-settings-small-business-exemption.pg.test.ts

ALTER TABLE public.company_settings
  ADD COLUMN IF NOT EXISTS vat_small_business_exemption boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION public.company_settings_small_business_exemption_off_when_registered()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF NEW.vat_small_business_exemption AND NEW.vat_registered IS DISTINCT FROM false THEN
    NEW.vat_small_business_exemption := false;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.company_settings_small_business_exemption_off_when_registered() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS company_settings_small_business_exemption_off_when_registered ON public.company_settings;
CREATE TRIGGER company_settings_small_business_exemption_off_when_registered
  BEFORE INSERT OR UPDATE OF vat_registered, vat_small_business_exemption ON public.company_settings
  FOR EACH ROW EXECUTE FUNCTION public.company_settings_small_business_exemption_off_when_registered();

NOTIFY pgrst, 'reload schema';
