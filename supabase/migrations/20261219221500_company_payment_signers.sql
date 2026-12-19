-- The personnummer a person signs bank payments with, remembered per person
-- AND company (#4960).
--
-- payment_signers (20261011110000) keeps one number per person, for every
-- company they work in. The number typed in the signing dialog need not be
-- the person's own: someone who prepares the payments types the number of the
-- owner who signs beside them, and that number then named the signer, and
-- was sent to the bank, in every other company the same person worked in.
--
-- The app reads and writes this table instead from the release that ships
-- with it. Nothing is copied: whose number a stored one is, and for which
-- company it was typed, is not known, so each person without a BankID login
-- types theirs once more per company. payment_signers is left as it is for the code
-- served until then; nothing reads it afterwards.
--
-- The row hangs on the membership: it goes when the person leaves the
-- company, when the company goes, and with the memberships
-- erase_user_personal_data deletes.
--
-- Encrypted as payment_signers and bankid_identities are
-- (encryptPersonalNumberForStorage); service role only, never on an order.
--
-- pg-test: covered-by tests/pg/company-payment-signers.pg.test.ts

CREATE TABLE public.company_payment_signers (
  company_id          uuid NOT NULL,
  user_id             uuid NOT NULL,
  personal_number_enc text NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, user_id),
  FOREIGN KEY (company_id, user_id)
    REFERENCES public.company_members (company_id, user_id) ON DELETE CASCADE
);

ALTER TABLE public.company_payment_signers ENABLE ROW LEVEL SECURITY;
-- No policies: service role only. The revoke keeps anon and authenticated
-- out even if a policy is ever added by mistake.
REVOKE ALL ON TABLE public.company_payment_signers FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.company_payment_signers TO service_role;

COMMENT ON TABLE public.company_payment_signers IS
  'The personnummer (encrypted) a member signs a company''s bank payments with, remembered after the bank accepted it once. Per person and company; goes with the membership. Service-role only.';

COMMENT ON TABLE public.payment_signers IS
  'Superseded by company_payment_signers (20261219221500): one number per person, for every company. No longer read or written by the app.';

NOTIFY pgrst, 'reload schema';
