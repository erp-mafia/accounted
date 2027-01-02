-- Saved recipients for transfers to an external bank account.
-- pg-test: tests/pg/transfer-recipients.pg.test.ts
--
-- A convenience list only: a payment order keeps its own copy of the account it
-- was approved for, so removing or renaming a recipient changes no payment.
-- The account of a saved row is fixed; another account is another row.
SELECT set_config('lock_timeout', '5s', true);

CREATE TABLE public.transfer_recipients (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id      uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  name            text NOT NULL CHECK (name = btrim(name) AND char_length(name) BETWEEN 1 AND 140),
  clearing_number text NOT NULL CHECK (clearing_number ~ '^([0-9]{4}|8[0-9]{4})$'),
  account_number  text NOT NULL CHECK (account_number ~ '^[0-9]{5,10}$'),
  created_by      uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, clearing_number, account_number)
);
CREATE INDEX transfer_recipients_created_by ON public.transfer_recipients (created_by);

ALTER TABLE public.transfer_recipients ENABLE ROW LEVEL SECURITY;
CREATE POLICY transfer_recipients_select ON public.transfer_recipients
  FOR SELECT TO authenticated
  USING (company_id IN (SELECT public.user_company_ids()));
CREATE POLICY transfer_recipients_insert ON public.transfer_recipients
  FOR INSERT TO authenticated
  WITH CHECK (company_id = public.current_active_company_id() AND public.current_user_can_write());
CREATE POLICY transfer_recipients_update ON public.transfer_recipients
  FOR UPDATE TO authenticated
  USING (company_id = public.current_active_company_id() AND public.current_user_can_write())
  WITH CHECK (company_id = public.current_active_company_id() AND public.current_user_can_write());
CREATE POLICY transfer_recipients_delete ON public.transfer_recipients
  FOR DELETE TO authenticated
  USING (company_id = public.current_active_company_id() AND public.current_user_can_write());

-- Saving a known account again renames it; the account itself cannot be changed.
REVOKE ALL ON TABLE public.transfer_recipients FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, DELETE, UPDATE (name) ON TABLE public.transfer_recipients TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.transfer_recipients TO service_role;
-- no-grant: anon on public.transfer_recipients (company data: signed-in members and the service role only)
