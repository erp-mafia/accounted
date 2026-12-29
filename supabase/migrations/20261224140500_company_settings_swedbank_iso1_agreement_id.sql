-- Swedbank's ISO 20022 1.0 agreement number for file payments.
--
-- Swedbank runs two file services, each with its own agreement:
--
--   ISO 2.0  swedbank_signer_id and swedbank_corporate_pay_id. Pays to bank
--            accounts, salaries among them; not to bankgiro or plusgiro.
--   ISO 1.0  one number: 06 + organisationsnummer + B + 3 digits (06, the 10
--            digits, B001). Supplier payments, bankgiro and plusgiro included.
--
-- A company that saves the number gets its supplier and tax payment files in
-- the ISO 1.0 form, with the number as the initiating party:
--
--   GrpHdr/InitgPty/Id/OrgId/Othr/Id  the agreement number, SchmeNm/Cd BANK
--
-- Plain nullable text, no CHECK, like the ids beside it: the format is
-- validated where it is entered (UpdateSettingsSchema). Read only for a
-- company whose bank resolves to Swedbank (BIC SWEDSESS). Salary files keep
-- the ISO 2.0 ids.

ALTER TABLE public.company_settings
  ADD COLUMN IF NOT EXISTS swedbank_iso1_agreement_id text;

COMMENT ON COLUMN public.company_settings.swedbank_iso1_agreement_id IS
  'Swedbank ISO 20022 1.0 payment agreement number (06 + organisationsnummer + B001). Assigned by Swedbank. When set, supplier and tax pain.001 files take the ISO 1.0 form with it as GrpHdr/InitgPty/Id/OrgId/Othr/Id, SchmeNm BANK.';

COMMENT ON COLUMN public.supplier_payment_batches.debtor_snapshot IS
  'Debtor at creation: {name, org_number, iban, bic, bankgiro, city}, plus swedbank_signer_id and swedbank_corporate_pay_id, or swedbank_iso1_agreement_id, for a Swedbank debtor, or nordea_signer_id and nordea_agreement_id for a Nordea debtor. Immutable: regenerating the file reads only this.';

NOTIFY pgrst, 'reload schema';
