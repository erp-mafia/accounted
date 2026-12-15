-- Attest of utlägg (expense claims) before they are paid out.
--
-- A company that attests its supplier invoices may let the same attesters and
-- limits attest its utlägg too: company_attest_policies.expense_claims. With
-- it on, an utlägg the policy requires attest for (the threshold, the
-- attesters, any or all, two attesters from an amount, the limits per
-- person, the substitutes) is not paid through the bank or put on a payslip
-- until it is attested. Who registered the utlägg never attests it, and
-- neither does the employee it is owed to. The rules are the supplier
-- invoices' own (src/lib/supplier-invoices/attest-policy.ts), read by
-- src/lib/supplier-invoices/expense-claim-attest.ts.
--
-- 1. The switch on the policy, in the policy's audit.
-- 2. The decisions: expense_claim_attestations, append only, written by the
--    server as the service role after its own checks. Members read them.
--    Protected as supplier_invoice_attestations is today: the attester and
--    the attester a substitute acted for are RESTRICT into auth.users
--    (20261028214917, 20261108180000), the grants name each role's verbs.
--
-- pg-test: tests/pg/expense-claim-attest.pg.test.ts

-- 1. The switch -----------------------------------------------------------------

ALTER TABLE public.company_attest_policies
  ADD COLUMN expense_claims boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.company_attest_policies.expense_claims IS
  'The policy attests utlägg too: an expense claim it requires attest for is not paid through the bank or on a payslip until attested. Off: utlägg are not attested.';

-- The policy's audit (20261213174500) logs a save that changes a rule; this
-- switch is one.
DROP TRIGGER audit_company_attest_policies_update ON public.company_attest_policies;
CREATE TRIGGER audit_company_attest_policies_update
  AFTER UPDATE ON public.company_attest_policies
  FOR EACH ROW
  WHEN (
    OLD.enabled IS DISTINCT FROM NEW.enabled
    OR OLD.threshold_amount IS DISTINCT FROM NEW.threshold_amount
    OR OLD.mode IS DISTINCT FROM NEW.mode
    OR OLD.attesters IS DISTINCT FROM NEW.attesters
    OR OLD.preparer_may_attest IS DISTINCT FROM NEW.preparer_may_attest
    OR OLD.two_step_from_sek IS DISTINCT FROM NEW.two_step_from_sek
    OR OLD.pre_attesters IS DISTINCT FROM NEW.pre_attesters
    OR OLD.project_attesters IS DISTINCT FROM NEW.project_attesters
    OR OLD.supplier_rules IS DISTINCT FROM NEW.supplier_rules
    OR OLD.expense_claims IS DISTINCT FROM NEW.expense_claims
  )
  EXECUTE FUNCTION public.audit_company_attest_policies();

-- 2. The decisions --------------------------------------------------------------

CREATE TABLE public.expense_claim_attestations (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id        uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  -- The claim, bound to the same company: a decision never names another company's claim.
  expense_claim_id  uuid NOT NULL,
  -- The attester. RESTRICT: the company keeps the record of who attested or
  -- rejected (accounts are erased as tombstones, never deleted).
  user_id           uuid NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  decision          text NOT NULL CHECK (decision IN ('approved', 'rejected')),
  comment           text CHECK (comment IS NULL OR char_length(comment) <= 1000),
  -- Where the decision was made: in the app, signed in. Other doors come later.
  source            text NOT NULL DEFAULT 'app' CHECK (source IN ('app', 'email_link', 'api', 'mcp')),
  -- The approval's place in the round, and the limit in SEK that applied to it (null: none).
  step              integer CHECK (step IS NULL OR step > 0),
  limit_sek         numeric(15,2),
  -- The attester a substitute acted for: the approval counts as theirs.
  on_behalf_of      uuid REFERENCES auth.users(id) ON DELETE RESTRICT,
  decided_at        timestamptz NOT NULL DEFAULT now(),
  -- A deleted claim takes its attest trail with it, as a deleted supplier invoice does.
  FOREIGN KEY (expense_claim_id, company_id)
    REFERENCES public.expense_claims(id, company_id) ON DELETE CASCADE
);

COMMENT ON TABLE public.expense_claim_attestations IS
  'Every attest decision on an utlägg (expense claim): who approved or rejected it, when and with what comment. Append only, written by the server. A rejection starts a new round: approvals before it no longer count.';

CREATE INDEX expense_claim_attestations_claim ON public.expense_claim_attestations (expense_claim_id, decided_at);
CREATE INDEX expense_claim_attestations_company ON public.expense_claim_attestations (company_id, decided_at DESC);

ALTER TABLE public.expense_claim_attestations ENABLE ROW LEVEL SECURITY;

-- Members read the trail; nobody writes it from a browser session: the
-- server records a decision as the service role after its own checks, and
-- nothing ever updates or deletes one.
CREATE POLICY "expense_claim_attestations_select_member" ON public.expense_claim_attestations
  FOR SELECT USING (company_id IN (SELECT public.user_company_ids()));

-- Each role gets exactly its verbs, whatever a database's default privileges.
REVOKE ALL ON TABLE public.expense_claim_attestations FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.expense_claim_attestations TO authenticated;
GRANT SELECT, INSERT ON TABLE public.expense_claim_attestations TO service_role;
-- no-grant: anon on public.expense_claim_attestations (audit trail, members only)
