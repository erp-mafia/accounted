-- A member of an association who is not employed there reports an expense
-- (utlägg) with its receipt through a login of their own.
-- pg-test: tests/pg/expense-submitters.pg.test.ts
--
-- Until now a login for reporting expenses (employee_logins, 20261207003000)
-- hung on an employees row, which needs a personnummer and puts the person in
-- payroll, so an association whose members pay for things had to let someone
-- with write access type every expense for them.
--
-- WHAT CHANGES
-- ------------
-- 1. expense_submitters: a person the company lets report expenses, a name
--    and an e-mail address and nothing else. Not an employees row: payroll,
--    the AGI and the number of employees read that table. removed_at: no
--    longer on the list, with the login revoked; the row stays, since their
--    reports and claims do.
-- 2. employee_logins is the login of either an employee or such a person:
--    submitter_id beside employee_id, exactly one of them set. The invite,
--    its token, the accepting and the revoking are the same for both.
-- 3. employee_expense_reports likewise: submitter_id beside employee_id,
--    bound to the login it was made through as employee_id is. submitter_id
--    cannot change on a report: login_id and employee_id do not
--    (employee_expense_reports_guard) and a login has one person.
--    The payroll reports (absence, worked hours, pay additions) keep their
--    employee_id NOT NULL and bound to the login, so the login of a person
--    who is not employed makes none of them.
-- 4. expense_claims_employee_report_claim_held(): the claim registered from
--    such a report names no employee, and its claimant is the person who
--    reported it, by name.
-- 5. caller_has_employee_login(): also true for a person with a live login
--    in expense_submitters, so the middleware sends them to their own page.
--
-- RLS: as employee_logins. Members of the company read expense_submitters,
-- nobody's session writes it, and the person has no policy of their own.
--
-- LOCKS: the key to companies and the changes of the two tables lock tables
-- requests write all day. They are taken together, waiting half a second at
-- most, and tried again a second later (precedent 20261214170000).

-- =============================================================================
-- 1. expense_submitters
-- =============================================================================
-- The key to companies is added in section 2, under its locks.
CREATE TABLE public.expense_submitters (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  -- The claimant of the expense claims registered from their reports.
  name       text NOT NULL CHECK (name = btrim(name) AND char_length(name) BETWEEN 1 AND 200),
  -- Where the invite goes, and the account that accepts it signs in with it.
  email      text NOT NULL CHECK (email <> '' AND email = lower(btrim(email))),
  removed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  -- Target of the keys below.
  CONSTRAINT expense_submitters_id_company_key UNIQUE (id, company_id),
  -- One row per address: a person who is added again is the same row.
  CONSTRAINT expense_submitters_company_email_key UNIQUE (company_id, email)
);

COMMENT ON TABLE public.expense_submitters IS
  'A person who is not employed in the company (a member of an association) and may report expenses (utlägg) there through a login of their own (employee_logins.submitter_id). A name and an e-mail address, never payroll data. Read by the company''s members, written by the server only.';
COMMENT ON COLUMN public.expense_submitters.removed_at IS
  'When the person was taken off the list: their login is revoked. The row stays with the reports they made.';

-- A claim without an employee is paid out by its claimant's name
-- (create_expense_payout_batch, lib/expenses/expense-payout-candidates.ts):
-- two people with one name would be paid as one. A removed person's name is
-- free again: most often it is the same person, added with a new address.
CREATE UNIQUE INDEX expense_submitters_one_listed_per_name
  ON public.expense_submitters (company_id, lower(name))
  WHERE removed_at IS NULL;

ALTER TABLE public.expense_submitters ENABLE ROW LEVEL SECURITY;

CREATE POLICY expense_submitters_select_members ON public.expense_submitters
  FOR SELECT TO authenticated
  USING (company_id IN (SELECT public.user_company_ids()));

-- Written only by the server (added, removed) after its own gates.
GRANT SELECT ON TABLE public.expense_submitters TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.expense_submitters TO service_role;
-- no-grant: anon on public.expense_submitters (names and addresses of a company's members: never public)

-- The table-level writer guard (20260902093000), as on every company table.
CREATE TRIGGER aa_enforce_company_writer_role
  BEFORE INSERT OR UPDATE OR DELETE ON public.expense_submitters
  FOR EACH ROW EXECUTE FUNCTION public.enforce_company_writer_role();

CREATE TRIGGER set_updated_at_expense_submitters
  BEFORE UPDATE ON public.expense_submitters
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

CREATE TRIGGER audit_expense_submitters
  AFTER INSERT OR UPDATE OR DELETE ON public.expense_submitters
  FOR EACH ROW EXECUTE FUNCTION public.write_audit_log();

-- =============================================================================
-- 2. The login and the report of a person who is not employed
-- =============================================================================
DO $$
BEGIN
  PERFORM set_config('lock_timeout', '500ms', true);
  FOR attempt IN 1..20 LOOP
    BEGIN
      LOCK TABLE public.companies IN SHARE ROW EXCLUSIVE MODE;
      LOCK TABLE public.employee_logins, public.employee_expense_reports IN ACCESS EXCLUSIVE MODE;

      ALTER TABLE public.expense_submitters
        ADD CONSTRAINT expense_submitters_company_id_fkey
          FOREIGN KEY (company_id) REFERENCES public.companies (id) ON DELETE CASCADE;

      ALTER TABLE public.employee_logins
        ALTER COLUMN employee_id DROP NOT NULL,
        ADD COLUMN submitter_id uuid,
        ADD CONSTRAINT employee_logins_one_person
          CHECK (num_nonnulls(employee_id, submitter_id) = 1),
        ADD CONSTRAINT employee_logins_submitter_id_fkey
          FOREIGN KEY (submitter_id, company_id)
          REFERENCES public.expense_submitters (id, company_id) ON DELETE CASCADE,
        -- Target of the reports' binding below.
        ADD CONSTRAINT employee_logins_id_submitter_company_key UNIQUE (id, submitter_id, company_id);

      CREATE UNIQUE INDEX employee_logins_one_live_per_submitter
        ON public.employee_logins (submitter_id)
        WHERE revoked_at IS NULL AND submitter_id IS NOT NULL;
      CREATE INDEX idx_employee_logins_submitter_sent
        ON public.employee_logins (submitter_id, invite_sent_at DESC)
        WHERE submitter_id IS NOT NULL;

      ALTER TABLE public.employee_expense_reports
        ALTER COLUMN employee_id DROP NOT NULL,
        ADD COLUMN submitter_id uuid,
        ADD CONSTRAINT employee_expense_reports_one_person
          CHECK (num_nonnulls(employee_id, submitter_id) = 1),
        ADD CONSTRAINT employee_expense_reports_submitter_id_fkey
          FOREIGN KEY (submitter_id, company_id)
          REFERENCES public.expense_submitters (id, company_id) ON DELETE CASCADE,
        -- The report belongs to the link it was made through, of the same
        -- person and company.
        ADD CONSTRAINT employee_expense_reports_login_submitter_fkey
          FOREIGN KEY (login_id, submitter_id, company_id)
          REFERENCES public.employee_logins (id, submitter_id, company_id) ON DELETE CASCADE;

      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      -- Everything this attempt did is undone and its locks are let go.
      IF attempt = 20 THEN
        RAISE;
      END IF;
      PERFORM pg_sleep(1);
    END;
  END LOOP;
END;
$$;

COMMENT ON TABLE public.employee_logins IS
  'A person''s own login for what they report to the company: one auth user linked to one employees row (absence, worked hours, pay additions, expenses) or to one expense_submitters row (expenses only). Never a company membership; read by the company''s members, written by the server only.';
COMMENT ON COLUMN public.employee_logins.submitter_id IS
  'The person who is not employed (expense_submitters) this login is for; null for an employee''s login.';
COMMENT ON COLUMN public.employee_expense_reports.submitter_id IS
  'The person who is not employed (expense_submitters) whose expense this is; null for an employee''s.';

-- =============================================================================
-- 3. The claim registered from a report is the reporting person's own
-- =============================================================================
-- The function of 20261214170000 with the person asked for both kinds. An
-- employee's claim names the employee; a claim of someone who is not employed
-- names no employee, and its claimant is the person's name as the company has
-- it, so an approval never owes the money to anyone else.
CREATE OR REPLACE FUNCTION public.expense_claims_employee_report_claim_held()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  PERFORM 1
    FROM public.employee_expense_reports r
   WHERE r.id = (NEW.metadata ->> 'employee_expense_report_id')::uuid
     AND r.company_id = NEW.company_id
     AND r.employee_id IS NOT DISTINCT FROM NEW.employee_id
     AND (r.submitter_id IS NULL
          OR EXISTS (
            SELECT 1
              FROM public.expense_submitters s
             WHERE s.id = r.submitter_id
               AND s.company_id = r.company_id
               AND s.name = NEW.claimant_name
          ))
     AND r.document_id = NEW.document_id
     AND r.status = 'approving'
     AND r.decided_by = NEW.user_id
     AND r.decided_at = (NEW.metadata ->> 'employee_expense_report_claimed_at')::timestamptz
     AND r.decided_at >= clock_timestamp() - interval '2 minutes'
   FOR SHARE OF r;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORT_CLAIM_LOST: the approval''s claim on the report is not held'
      USING ERRCODE = 'lock_not_available';
  END IF;
  RETURN NEW;
END;
$$;

-- =============================================================================
-- 4. caller_has_employee_login()
-- =============================================================================
CREATE OR REPLACE FUNCTION public.caller_has_employee_login()
  RETURNS boolean
  LANGUAGE sql
  STABLE SECURITY DEFINER
  SET search_path TO 'public'
AS $function$
  SELECT EXISTS (
    SELECT 1
    FROM public.employee_logins l
    JOIN public.companies c ON c.id = l.company_id
    LEFT JOIN public.employees e ON e.id = l.employee_id AND e.company_id = l.company_id
    LEFT JOIN public.expense_submitters s ON s.id = l.submitter_id AND s.company_id = l.company_id
    WHERE l.user_id = auth.uid()
      AND l.accepted_at IS NOT NULL
      AND l.revoked_at IS NULL
      AND c.archived_at IS NULL
      AND (e.is_active OR (s.id IS NOT NULL AND s.removed_at IS NULL))
  );
$function$;

COMMENT ON FUNCTION public.caller_has_employee_login() IS
  'Whether the caller holds a live login (employee_logins) of an active employee, or of a person who reports expenses without being employed (expense_submitters), in a company that is not archived. One boolean about the caller; read by the middleware to send a person with no company to /anstalld.';

NOTIFY pgrst, 'reload schema';
