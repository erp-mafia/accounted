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
-- 3. The facts the attest reads from the claim: who registered it, who it is
--    owed to, the amount and the company. A signed-in session registers a
--    claim only in its own name (expense_claims_insert) and never changes
--    them afterwards (guard_expense_claim_attest_facts).
-- 4. A claim on a payslip line, where the policy attests utlägg: the server
--    links it as the service role after its attest check, and a session that
--    links one itself is refused (guard_salary_line_expense_claim_link).
--
-- pg-test: tests/pg/expense-claim-attest.pg.test.ts

-- The locks ----------------------------------------------------------------------
--
-- The decisions' table (section 2) is made first, without its keys. Then
-- every lock the changes below take is taken in one short attempt, retried
-- (as in 20261214170000): ACCESS EXCLUSIVE on expense_claims and
-- company_attest_policies, SHARE ROW EXCLUSIVE on salary_line_items and
-- companies, and on auth.users through the table's keys, added in the same
-- attempt. So no statement upgrades a lock it holds, and none waits without a
-- limit while it holds one. The limit is set back once the locks are held.

CREATE TABLE public.expense_claim_attestations (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id        uuid NOT NULL,
  -- The claim, bound to the same company: a decision never names another company's claim.
  expense_claim_id  uuid NOT NULL,
  -- The attester. RESTRICT: the company keeps the record of who attested or
  -- rejected (accounts are erased as tombstones, never deleted).
  user_id           uuid NOT NULL,
  decision          text NOT NULL CHECK (decision IN ('approved', 'rejected')),
  comment           text CHECK (comment IS NULL OR char_length(comment) <= 1000),
  -- Where the decision was made: in the app, signed in. Other doors come later.
  source            text NOT NULL DEFAULT 'app' CHECK (source IN ('app', 'email_link', 'api', 'mcp')),
  -- The approval's place in the round, and the limit in SEK that applied to it (null: none).
  step              integer CHECK (step IS NULL OR step > 0),
  limit_sek         numeric(15,2),
  -- The attester a substitute acted for: the approval counts as theirs.
  on_behalf_of      uuid,
  decided_at        timestamptz NOT NULL DEFAULT now()
);

DO $$
DECLARE
  v_lock_timeout text := current_setting('lock_timeout');
BEGIN
  PERFORM set_config('lock_timeout', '500ms', true);
  FOR attempt IN 1..20 LOOP
    BEGIN
      LOCK TABLE public.expense_claims, public.company_attest_policies IN ACCESS EXCLUSIVE MODE;
      LOCK TABLE public.salary_line_items, public.companies IN SHARE ROW EXCLUSIVE MODE;

      ALTER TABLE public.expense_claim_attestations
        ADD CONSTRAINT expense_claim_attestations_company_id_fkey
          FOREIGN KEY (company_id) REFERENCES public.companies (id) ON DELETE CASCADE,
        -- A deleted claim takes its attest trail with it, as a deleted supplier invoice does.
        ADD CONSTRAINT expense_claim_attestations_expense_claim_id_company_id_fkey
          FOREIGN KEY (expense_claim_id, company_id)
          REFERENCES public.expense_claims (id, company_id) ON DELETE CASCADE,
        ADD CONSTRAINT expense_claim_attestations_user_id_fkey
          FOREIGN KEY (user_id) REFERENCES auth.users (id) ON DELETE RESTRICT,
        ADD CONSTRAINT expense_claim_attestations_on_behalf_of_fkey
          FOREIGN KEY (on_behalf_of) REFERENCES auth.users (id) ON DELETE RESTRICT;

      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      -- Everything this attempt did is undone and its locks are let go.
      IF attempt = 20 THEN
        RAISE;
      END IF;
      PERFORM pg_sleep(1);
    END;
  END LOOP;
  PERFORM set_config('lock_timeout', v_lock_timeout, true);
END;
$$;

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

-- The table is created above, its keys with the locks.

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

-- 3. The facts the attest reads ---------------------------------------------------
--
-- The attest of a claim is read from the claim each time: user_id (who
-- registered it, never its attester), employee_id (who it is owed to, never
-- its attester either, and who a bank payment pays), amount_sek (the
-- threshold, the two-step amount, the limits) and company_id. The app
-- registers a claim in the signed-in person's name (expense-claims-service.ts)
-- and never changes these afterwards: the payout functions write only status
-- and payout_batch_id. A signed-in session is held to that: it registers a
-- claim only in its own name (the insert policy) and changes none of the four
-- (the trigger). The service role (v1, MCP) and SECURITY DEFINER functions
-- pass, as with guard_supplier_invoice_attest_marker (20261028214917); so do
-- referential actions, which run as the table's owner.

-- The policy of 20261027060817, plus the registrant: the signed-in person.
ALTER POLICY expense_claims_insert ON public.expense_claims
  WITH CHECK (
    user_id = (SELECT auth.uid())
    AND company_id IN (
      SELECT cm.company_id FROM public.company_members cm
      WHERE cm.user_id = (SELECT auth.uid())
        AND cm.role = ANY (ARRAY['owner'::text, 'admin'::text, 'member'::text])
    )
  );

-- SECURITY INVOKER on purpose: current_user is the role that wrote the row.
-- The trigger fires whatever EXECUTE grants say, so nobody needs to call it.
CREATE FUNCTION public.guard_expense_claim_attest_facts()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO ''
AS $$
BEGIN
  IF current_user IN ('authenticated', 'anon') THEN
    RAISE EXCEPTION 'Vem som registrerade utlägget, vem det gäller och beloppet ändras inte efter registreringen.'
      USING ERRCODE = '42501',
            DETAIL = format('expense claim %s: user_id, employee_id, amount_sek and company_id are set when it is registered', NEW.id),
            HINT = 'Ta bort utlägget och registrera det igen.';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_expense_claim_attest_facts() FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON FUNCTION public.guard_expense_claim_attest_facts() IS
  'Refuses a session (authenticated, anon) that changes an expense claim''s user_id, employee_id, amount_sek or company_id: the attest of utlägg reads them from the claim.';

CREATE TRIGGER guard_expense_claim_attest_facts
  BEFORE UPDATE OF user_id, employee_id, amount_sek, company_id ON public.expense_claims
  FOR EACH ROW
  WHEN (NEW.user_id IS DISTINCT FROM OLD.user_id
        OR NEW.employee_id IS DISTINCT FROM OLD.employee_id
        OR NEW.amount_sek IS DISTINCT FROM OLD.amount_sek
        OR NEW.company_id IS DISTINCT FROM OLD.company_id)
  EXECUTE FUNCTION public.guard_expense_claim_attest_facts();

-- 4. A claim on a payslip line ---------------------------------------------------
--
-- "Lägg till utlägg" puts a claim on a payslip only after the attest gate
-- (lib/salary/expense-claim-lines.ts). Where the policy and its switch for
-- utlägg are on, it writes the line as the service role
-- (PAYMENT_ATTEST_GATE.expenseClaimLinksByServer reads the same two
-- columns), and a session that sets or moves a line's source_expense_claim_id
-- is refused. Clearing a link stays open, and so does every other line. Where
-- the switch is off, as for every company until it is turned on, nothing
-- changes: the code served before this migration keeps writing as it did.
--
-- SECURITY INVOKER, as guard_expense_claim_attest_facts: current_user is the
-- role that wrote the row. A session reads its own company's policy under
-- RLS, the company it writes the line for.
CREATE FUNCTION public.guard_salary_line_expense_claim_link()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO ''
AS $$
BEGIN
  IF current_user NOT IN ('authenticated', 'anon') THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.source_expense_claim_id IS NOT DISTINCT FROM OLD.source_expense_claim_id THEN
    RETURN NEW;
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.company_attest_policies p
     WHERE p.company_id = NEW.company_id AND p.enabled AND p.expense_claims
  ) THEN
    RAISE EXCEPTION 'Ett utlägg läggs på lönen med Lägg till utlägg, som först ser att det är attesterat.'
      USING ERRCODE = '42501',
            DETAIL = format('salary line %s: source_expense_claim_id is written by the server where the attest policy attests utlägg', NEW.id);
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_salary_line_expense_claim_link() FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON FUNCTION public.guard_salary_line_expense_claim_link() IS
  'Refuses a session (authenticated, anon) that links an expense claim to a payslip line where the company''s attest policy attests utlägg: the server links it as the service role after its attest check.';

CREATE TRIGGER guard_salary_line_expense_claim_link
  BEFORE INSERT OR UPDATE OF source_expense_claim_id ON public.salary_line_items
  FOR EACH ROW
  WHEN (NEW.source_expense_claim_id IS NOT NULL)
  EXECUTE FUNCTION public.guard_salary_line_expense_claim_link();
