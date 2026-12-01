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

ALTER TABLE public.company_settings
  ADD COLUMN IF NOT EXISTS vat_small_business_exemption boolean NOT NULL DEFAULT false;

NOTIFY pgrst, 'reload schema';
