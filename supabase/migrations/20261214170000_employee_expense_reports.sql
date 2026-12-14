-- Employees report an expense (utlägg) with its receipt through their own
-- login, and the employer approves it into an expense claim, as absence
-- (20261207003000) and worked hours (20261209233617).
-- pg-test: tests/pg/employee-expense-reports.pg.test.ts
--
-- WHAT CHANGES
-- ------------
-- 1. employee_expense_reports: one expense an employee reports through their
--    live employee_logins link (what it was for, and the receipt), what the
--    system read off the receipt (its date and its amount in SEK), and the
--    employer's decision. Approving registers an
--    expense claim through the app's own registration, which posts its
--    verifikat; the report row is kept whatever the decision, and an approved
--    one names the claim it became. A guard keeps what the employee reported
--    unchanged, lets the receipt be read once while the report waits, and
--    allows only the status steps below.
-- 2. An expense claim names the report it was registered from, and the
--    approval claim it was registered under, in metadata
--    (employee_expense_report_id, employee_expense_report_claimed_at). One
--    report becomes at most one claim (a unique index), the names never
--    change, and a claim is registered for a report only while that very
--    approval claim is held by the person registering it
--    (expense_claims_employee_report_claim_held).
-- 3. employee_expense_report_claim_state(): whether a claim names a report
--    and has its posted verifikat. The one definition, asked by every step
--    below.
-- 4. decide_employee_expense_report(): the one way a report is decided,
--    server only: 'claim' (pending -> approving, a lapsed claim taken over,
--    or the holder's own claim taken again), 'approve' once a registered
--    claim names the report, 'release' (approving -> pending, never after a
--    takeover nor while a claim names the report), 'reject' (a pending
--    report, and one whose approval claim has lapsed with no registered
--    claim). The person who reported the expense never decides it, also when
--    they write in the company.
--
-- RLS: members of the company read the table. Nobody's session writes it:
-- the employee's reads and writes go through the server's employment routes
-- on the service role, pinned to the link found from the signed-in user id,
-- and the employer's decision goes through the function above.
--
-- LOCKS: the foreign keys of the new table, the index on expense_claims and
-- the two triggers on it each lock a table that requests write all day. All
-- of those locks are taken first, in one step that waits half a second at
-- most: when one of the tables is taken, the step lets go of everything and
-- tries again a second later, so no request queues behind the migration
-- (precedent 20261211063040, 20261213121740). One statement, so the limit
-- holds whether the runner sends the file in a transaction or not.

-- =============================================================================
-- 1. employee_expense_reports
-- =============================================================================
-- The keys to other tables are added in section 3, under its locks.
CREATE TABLE public.employee_expense_reports (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id       uuid NOT NULL,
  employee_id      uuid NOT NULL,
  login_id         uuid NOT NULL,
  requested_by     uuid NOT NULL,
  -- What the employee states: what the expense was for. Empty for a report
  -- made with the receipt alone; the employee says it once, while the report
  -- waits (the guard below).
  description      text CHECK (description IS NULL OR char_length(description) BETWEEN 1 AND 300),
  -- The amount the employee says the receipt is for, when the reading got it
  -- wrong: said once, while the report waits. The approver states the
  -- claim's amount either way.
  stated_amount_sek numeric(15, 2) CHECK (stated_amount_sek IS NULL OR stated_amount_sek > 0),
  -- The date on the receipt and its amount (gross, VAT included), as the
  -- system read them off it. Empty until the receipt is read, and for a
  -- receipt that is not read or gave neither: the approver states them.
  expense_date     date,
  amount_sek       numeric(15, 2) CHECK (amount_sek IS NULL OR amount_sek > 0),
  -- The reading of the receipt as the app's document reading answers it
  -- (seller, date, currency, totals); null when none was made or it failed.
  -- read_at: when the reading ended, whatever it gave; set when the report
  -- is made for a receipt that is never read.
  reading          jsonb,
  read_at          timestamptz,
  -- The receipt. Required when the report is made (the insert trigger below)
  -- and never swapped; cleared only when the document row itself goes, as on
  -- expense_claims.
  document_id      uuid,
  status           text NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending', 'approving', 'approved', 'rejected', 'withdrawn')),
  decided_by       uuid,
  decided_at       timestamptz,
  decision_note    text CHECK (decision_note IS NULL OR char_length(decision_note) <= 500),
  -- When an approval claim that had lapsed was first taken over: such a
  -- claim is never released.
  taken_over_at    timestamptz,
  -- The expense claim an approved report became.
  expense_claim_id uuid,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),

  -- decided_at is the claim's time while approving, the decision's after.
  CONSTRAINT employee_expense_reports_decided
    CHECK ((status IN ('approving', 'approved', 'rejected')) = (decided_at IS NOT NULL)),
  CONSTRAINT employee_expense_reports_taken_over_kept
    CHECK (taken_over_at IS NULL OR status IN ('approving', 'approved', 'rejected')),
  CONSTRAINT employee_expense_reports_claim_when_approved
    CHECK (expense_claim_id IS NULL OR status = 'approved'),
  CONSTRAINT employee_expense_reports_reading_when_read
    CHECK (reading IS NULL OR read_at IS NOT NULL)
);

COMMENT ON TABLE public.employee_expense_reports IS
  'An expense (utlägg) an employee reported through their own login with its receipt, waiting for or carrying the employer''s decision. Approving registers an expense claim; the report row is kept.';

-- A claim is the claim of one report, and a receipt the receipt of one.
CREATE UNIQUE INDEX employee_expense_reports_one_per_claim
  ON public.employee_expense_reports (expense_claim_id)
  WHERE expense_claim_id IS NOT NULL;
CREATE UNIQUE INDEX employee_expense_reports_one_per_document
  ON public.employee_expense_reports (document_id)
  WHERE document_id IS NOT NULL;
CREATE INDEX idx_employee_expense_reports_company_status
  ON public.employee_expense_reports (company_id, status);
CREATE INDEX idx_employee_expense_reports_login
  ON public.employee_expense_reports (login_id, created_at DESC);

ALTER TABLE public.employee_expense_reports ENABLE ROW LEVEL SECURITY;

CREATE POLICY employee_expense_reports_select_members ON public.employee_expense_reports
  FOR SELECT TO authenticated
  USING (company_id IN (SELECT public.user_company_ids()));

-- Created and withdrawn by the server for the employee, decided through
-- decide_employee_expense_report (service role). No session writes a row.
GRANT SELECT ON TABLE public.employee_expense_reports TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.employee_expense_reports TO service_role;
-- no-grant: anon on public.employee_expense_reports (expense records of a company: never public)

CREATE FUNCTION public.employee_expense_reports_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.employee_id IS DISTINCT FROM OLD.employee_id
     OR NEW.login_id IS DISTINCT FROM OLD.login_id
     OR NEW.requested_by IS DISTINCT FROM OLD.requested_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     -- The receipt is cleared when its document row goes, never swapped.
     OR (NEW.document_id IS DISTINCT FROM OLD.document_id AND NEW.document_id IS NOT NULL) THEN
    RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORT_IMMUTABLE: what the employee reported does not change'
      USING ERRCODE = 'check_violation';
  END IF;

  -- What the employee adds after the report is made: what the expense was
  -- for, and the amount when the reading got it wrong. Each is said once, by
  -- the server for the employee, while the report waits, and neither is
  -- taken back or changed after that. Nothing else changes with them.
  IF NEW.description IS DISTINCT FROM OLD.description
     OR NEW.stated_amount_sek IS DISTINCT FROM OLD.stated_amount_sek THEN
    IF (NEW.description IS DISTINCT FROM OLD.description
        AND (OLD.description IS NOT NULL OR NEW.description IS NULL))
       OR (NEW.stated_amount_sek IS DISTINCT FROM OLD.stated_amount_sek
           AND (OLD.stated_amount_sek IS NOT NULL OR NEW.stated_amount_sek IS NULL))
       OR OLD.status <> 'pending'
       OR NEW.status IS DISTINCT FROM OLD.status
       OR NEW.document_id IS DISTINCT FROM OLD.document_id
       OR NEW.expense_date IS DISTINCT FROM OLD.expense_date
       OR NEW.amount_sek IS DISTINCT FROM OLD.amount_sek
       OR NEW.reading IS DISTINCT FROM OLD.reading
       OR NEW.read_at IS DISTINCT FROM OLD.read_at
       OR NEW.decided_by IS DISTINCT FROM OLD.decided_by
       OR NEW.decided_at IS DISTINCT FROM OLD.decided_at
       OR NEW.decision_note IS DISTINCT FROM OLD.decision_note
       OR NEW.taken_over_at IS DISTINCT FROM OLD.taken_over_at
       OR NEW.expense_claim_id IS DISTINCT FROM OLD.expense_claim_id
       OR public.jwt_caller_is_end_user() THEN
      RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORT_IMMUTABLE: what the employee reported is said once, while the report waits'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  -- The receipt is read once, by the server, while the report waits: the
  -- date, the amount and the reading are set together with read_at, and
  -- none of them changes after that. Nothing else changes with them.
  IF NEW.expense_date IS DISTINCT FROM OLD.expense_date
     OR NEW.amount_sek IS DISTINCT FROM OLD.amount_sek
     OR NEW.reading IS DISTINCT FROM OLD.reading
     OR NEW.read_at IS DISTINCT FROM OLD.read_at THEN
    IF OLD.read_at IS NOT NULL
       OR NEW.read_at IS NULL
       OR OLD.status <> 'pending'
       OR NEW.status IS DISTINCT FROM OLD.status
       OR NEW.document_id IS DISTINCT FROM OLD.document_id
       OR NEW.decided_by IS DISTINCT FROM OLD.decided_by
       OR NEW.decided_at IS DISTINCT FROM OLD.decided_at
       OR NEW.decision_note IS DISTINCT FROM OLD.decision_note
       OR NEW.taken_over_at IS DISTINCT FROM OLD.taken_over_at
       OR NEW.expense_claim_id IS DISTINCT FROM OLD.expense_claim_id
       OR public.jwt_caller_is_end_user() THEN
      RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORT_IMMUTABLE: the receipt of a report is read once, while the report waits'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  -- A reference cleared because its row is gone (the keys' ON DELETE SET
  -- NULL), with nothing else changed: the document or the claim was deleted,
  -- by whoever may delete it.
  IF NEW.status IS NOT DISTINCT FROM OLD.status
     AND NEW.decided_by IS NOT DISTINCT FROM OLD.decided_by
     AND NEW.decided_at IS NOT DISTINCT FROM OLD.decided_at
     AND NEW.decision_note IS NOT DISTINCT FROM OLD.decision_note
     AND NEW.taken_over_at IS NOT DISTINCT FROM OLD.taken_over_at
     AND (NEW.expense_claim_id IS NOT DISTINCT FROM OLD.expense_claim_id OR NEW.expense_claim_id IS NULL)
     AND (NEW.document_id IS DISTINCT FROM OLD.document_id
          OR NEW.expense_claim_id IS DISTINCT FROM OLD.expense_claim_id) THEN
    RETURN NEW;
  END IF;

  -- No person's session decides a report: the server does, through
  -- decide_employee_expense_report (sessions hold no UPDATE grant either).
  IF public.jwt_caller_is_end_user() THEN
    RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORT_DECIDED: a report is decided by the server only'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF NEW.status IS NOT DISTINCT FROM OLD.status THEN
    -- Only an approval claim is taken again (a new approver or a new time).
    IF NEW.expense_claim_id IS DISTINCT FROM OLD.expense_claim_id
       OR (OLD.status <> 'approving'
           AND (NEW.decided_by IS DISTINCT FROM OLD.decided_by
                OR NEW.decided_at IS DISTINCT FROM OLD.decided_at
                OR NEW.decision_note IS DISTINCT FROM OLD.decision_note
                OR NEW.taken_over_at IS DISTINCT FROM OLD.taken_over_at)) THEN
      RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORT_DECIDED: a decision is made once, with its status'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  -- pending -> approving (claimed), rejected or withdrawn;
  -- approving -> approved (a claim is registered) or pending (released);
  -- approving -> rejected only once the approval claim has lapsed
  -- (decide_employee_expense_report has found no registered claim).
  IF NOT (
    (OLD.status = 'pending' AND NEW.status IN ('approving', 'rejected', 'withdrawn'))
    OR (OLD.status = 'approving' AND NEW.status IN ('approved', 'pending'))
    OR (OLD.status = 'approving' AND NEW.status = 'rejected'
        AND OLD.decided_at < clock_timestamp() - interval '2 minutes')
  ) THEN
    RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORT_DECIDED: the report is already %', OLD.status
      USING ERRCODE = 'check_violation';
  END IF;

  -- An approved report names the claim registered from it, and no other.
  IF NEW.status = 'approved' AND NOT EXISTS (
    SELECT 1
      FROM public.expense_claims c
     WHERE c.id = NEW.expense_claim_id
       AND c.company_id = NEW.company_id
       AND c.metadata ->> 'employee_expense_report_id' = NEW.id::text
  ) THEN
    RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORT_NOT_REGISTERED: an approved report names the expense claim registered from it'
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER employee_expense_reports_guard
  BEFORE UPDATE ON public.employee_expense_reports
  FOR EACH ROW EXECUTE FUNCTION public.employee_expense_reports_guard();

-- A report is made waiting, with its receipt. A login has at most 20
-- reports open (waiting or being approved) at a time, makes at most 60 in
-- any 24 hours whatever became of them (each one made is a file stored and,
-- where the company has the document reading, a reading paid for), and a
-- file is the receipt of one open report of the login. All three are asked
-- here under a lock on the login, so reports made at the same moment are
-- counted one after the other, and the bounds hold whatever else is
-- configured (the app asks the first and the last before it stores the
-- file, lib/expenses/employee-expense-reports.ts).
CREATE FUNCTION public.employee_expense_reports_made_with_receipt()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF NEW.document_id IS NULL THEN
    RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORT_RECEIPT_REQUIRED: a report is made with its receipt'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status <> 'pending' THEN
    RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORT_DECIDED: a report is made waiting'
      USING ERRCODE = 'check_violation';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('employee_expense_reports:' || NEW.login_id::text, 0));
  IF (SELECT count(*)
        FROM public.employee_expense_reports r
       WHERE r.login_id = NEW.login_id
         AND r.status IN ('pending', 'approving')) >= 20 THEN
    RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORTS_TOO_MANY_OPEN: the login has its share of reports open'
      USING ERRCODE = 'check_violation';
  END IF;
  IF (SELECT count(*)
        FROM public.employee_expense_reports r
       WHERE r.login_id = NEW.login_id
         AND r.created_at > clock_timestamp() - interval '24 hours') >= 60 THEN
    RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORTS_TOO_MANY_TODAY: the login has made its share of reports in the last 24 hours'
      USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (
    SELECT 1
      FROM public.employee_expense_reports r
      JOIN public.document_attachments theirs
        ON theirs.id = r.document_id AND theirs.company_id = r.company_id
      JOIN public.document_attachments mine
        ON mine.id = NEW.document_id AND mine.company_id = NEW.company_id
     WHERE r.login_id = NEW.login_id
       AND r.status IN ('pending', 'approving')
       AND theirs.sha256_hash = mine.sha256_hash
  ) THEN
    RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORT_RECEIPT_ALREADY_SENT: the file is the receipt of an open report of the login already'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER employee_expense_reports_made_with_receipt
  BEFORE INSERT ON public.employee_expense_reports
  FOR EACH ROW EXECUTE FUNCTION public.employee_expense_reports_made_with_receipt();

-- The table-level writer guard (20260902093000), as on every company table.
CREATE TRIGGER aa_enforce_company_writer_role
  BEFORE INSERT OR UPDATE OR DELETE ON public.employee_expense_reports
  FOR EACH ROW EXECUTE FUNCTION public.enforce_company_writer_role();

CREATE TRIGGER set_updated_at_employee_expense_reports
  BEFORE UPDATE ON public.employee_expense_reports
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

CREATE TRIGGER audit_employee_expense_reports
  AFTER INSERT OR UPDATE OR DELETE ON public.employee_expense_reports
  FOR EACH ROW EXECUTE FUNCTION public.write_audit_log();

-- =============================================================================
-- 2. An expense claim names the report and the approval claim it came from
-- =============================================================================
-- A claim is registered for a report only under the approval claim it names:
-- the report is being approved by the person registering the claim, its
-- claim's time is the one the claim row carries, and that claim has not
-- lapsed (past the two minutes decide_employee_expense_report lets a
-- colleague take it over). So a rejected, withdrawn or waiting report
-- registers nothing, and neither does a registration that stalled under an
-- earlier claim, the same person's included, however late it arrives. The
-- claim is the report's own: its employee and its receipt. Under a share
-- lock on the report, so decide_employee_expense_report (FOR UPDATE) waits
-- for a registration that holds it and then sees the claim.
CREATE FUNCTION public.expense_claims_employee_report_claim_held()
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
     AND r.employee_id = NEW.employee_id
     AND r.document_id = NEW.document_id
     AND r.status = 'approving'
     AND r.decided_by = NEW.user_id
     AND r.decided_at = (NEW.metadata ->> 'employee_expense_report_claimed_at')::timestamptz
     AND r.decided_at >= clock_timestamp() - interval '2 minutes'
   FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORT_CLAIM_LOST: the approval''s claim on the report is not held'
      USING ERRCODE = 'lock_not_available';
  END IF;
  RETURN NEW;
END;
$$;

-- Postgres checks EXECUTE on a trigger function only at CREATE TRIGGER
-- (20261028041247): nothing calls it directly.
REVOKE ALL ON FUNCTION public.expense_claims_employee_report_claim_held() FROM PUBLIC, anon, authenticated;

-- The names are given when the claim is registered and never change.
CREATE FUNCTION public.expense_claims_employee_report_kept()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORT_IMMUTABLE: the report an expense claim was registered from does not change'
    USING ERRCODE = 'check_violation';
END;
$$;

REVOKE ALL ON FUNCTION public.expense_claims_employee_report_kept() FROM PUBLIC, anon, authenticated;

-- =============================================================================
-- 3. The keys, the index and the triggers that reach existing tables
-- =============================================================================
DO $$
BEGIN
  PERFORM set_config('lock_timeout', '500ms', true);
  FOR attempt IN 1..20 LOOP
    BEGIN
      -- What a foreign key and a trigger need on the table they reach, and
      -- more than the index build asks for. auth.users is locked by its two
      -- keys below, under the same limit.
      LOCK TABLE public.companies, public.employees, public.employee_logins,
        public.document_attachments, public.expense_claims IN SHARE ROW EXCLUSIVE MODE;

      ALTER TABLE public.employee_expense_reports
        ADD CONSTRAINT employee_expense_reports_company_id_fkey
          FOREIGN KEY (company_id) REFERENCES public.companies (id) ON DELETE CASCADE,
        ADD CONSTRAINT employee_expense_reports_requested_by_fkey
          FOREIGN KEY (requested_by) REFERENCES auth.users (id) ON DELETE CASCADE,
        ADD CONSTRAINT employee_expense_reports_decided_by_fkey
          FOREIGN KEY (decided_by) REFERENCES auth.users (id) ON DELETE SET NULL,
        ADD CONSTRAINT employee_expense_reports_employee_id_fkey
          FOREIGN KEY (employee_id, company_id)
          REFERENCES public.employees (id, company_id) ON DELETE CASCADE,
        -- The report belongs to the link it was made through, of the same
        -- employee and company.
        ADD CONSTRAINT employee_expense_reports_login_id_fkey
          FOREIGN KEY (login_id, employee_id, company_id)
          REFERENCES public.employee_logins (id, employee_id, company_id) ON DELETE CASCADE,
        -- A document and a claim of the same company. Only the reference is
        -- cleared when either row goes: the report stays.
        ADD CONSTRAINT employee_expense_reports_document_id_fkey
          FOREIGN KEY (document_id, company_id)
          REFERENCES public.document_attachments (id, company_id) ON DELETE SET NULL (document_id),
        ADD CONSTRAINT employee_expense_reports_expense_claim_id_fkey
          FOREIGN KEY (expense_claim_id, company_id)
          REFERENCES public.expense_claims (id, company_id) ON DELETE SET NULL (expense_claim_id);

      -- One report, at most one claim: a second registration for the same
      -- report is refused before anything is posted (the claim row is
      -- written first).
      CREATE UNIQUE INDEX expense_claims_one_per_employee_expense_report
        ON public.expense_claims ((metadata ->> 'employee_expense_report_id'))
        WHERE (metadata ->> 'employee_expense_report_id') IS NOT NULL;

      -- Only a claim that names a report: every other registration never
      -- runs either function.
      CREATE TRIGGER expense_claims_employee_report_claim_held
        BEFORE INSERT ON public.expense_claims
        FOR EACH ROW
        WHEN ((NEW.metadata ->> 'employee_expense_report_id') IS NOT NULL)
        EXECUTE FUNCTION public.expense_claims_employee_report_claim_held();

      CREATE TRIGGER expense_claims_employee_report_kept
        BEFORE UPDATE ON public.expense_claims
        FOR EACH ROW
        WHEN ((NEW.metadata ->> 'employee_expense_report_id') IS DISTINCT FROM (OLD.metadata ->> 'employee_expense_report_id')
              OR (NEW.metadata ->> 'employee_expense_report_claimed_at')
                 IS DISTINCT FROM (OLD.metadata ->> 'employee_expense_report_claimed_at'))
        EXECUTE FUNCTION public.expense_claims_employee_report_kept();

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

-- =============================================================================
-- 4. employee_expense_report_claim_state()
-- =============================================================================
-- The claim that names a report, and where its registration stands:
--   none        no claim names the report;
--   registered  a claim names it and its verifikat is posted (the one linked
--               on the claim row, or a posted verifikat whose source is the
--               claim, for a registration that posted and lost its link);
--   used        a claim row names it without a posted verifikat, and has
--               been paid out, put on a payslip or taken into a bank payment
--               that holds it (expense_claim_live_bank_payment,
--               20261213235400) all the same: it stays;
--   incomplete  a claim row names it without a posted verifikat and nothing
--               has used it: a registration under way, or one that stopped
--               half-way.
-- claimed_at is the approval claim the row was registered under.
-- SECURITY DEFINER: the bank payment's own definition of a held claim is not
-- executable by every role; the function is the server's alone (below).
CREATE FUNCTION public.employee_expense_report_claim_state(p_company_id uuid, p_report_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT COALESCE(
    (
      SELECT jsonb_build_object(
               'expense_claim_id', c.id,
               'state', CASE
                 WHEN EXISTS (
                   SELECT 1
                     FROM public.journal_entries je
                    WHERE je.company_id = c.company_id
                      AND je.status = 'posted'
                      AND (je.id = c.journal_entry_id
                           OR (je.source_type = 'expense_claim' AND je.source_id = c.id))
                 )
                 THEN 'registered'
                 WHEN c.status <> 'registered'
                      OR c.payout_batch_id IS NOT NULL
                      OR EXISTS (
                        SELECT 1
                          FROM public.salary_line_items sl
                         WHERE sl.company_id = c.company_id
                           AND sl.source_expense_claim_id = c.id
                      )
                      OR public.expense_claim_live_bank_payment(c.company_id, c.id) IS NOT NULL
                 THEN 'used'
                 ELSE 'incomplete'
               END,
               'claimed_at', COALESCE((c.metadata ->> 'employee_expense_report_claimed_at')::timestamptz, c.created_at)
             )
        FROM public.expense_claims c
       WHERE c.company_id = p_company_id
         AND c.metadata ->> 'employee_expense_report_id' = p_report_id::text
    ),
    jsonb_build_object('expense_claim_id', NULL, 'state', 'none', 'claimed_at', NULL)
  );
$$;

REVOKE ALL ON FUNCTION public.employee_expense_report_claim_state(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.employee_expense_report_claim_state(uuid, uuid) TO service_role;

-- =============================================================================
-- 5. decide_employee_expense_report()
-- =============================================================================
-- p_actor is the person deciding: the server calls this on the service role
-- after its own write gate, and the function asks again that the person is
-- an owner, admin or member of the company. p_claimed_at is the claim's
-- time, returned by 'claim' and handed back by 'release', so a release acts
-- only on the claim it was given. 'approve' needs no claim of its own: an
-- expense claim that names the report and stays (registered, or used) is what
-- approves it, so an approval whose answer was lost is finished by whoever
-- asks next, and an approved report answers 'approve' as it stands.
--
-- An approval claim lasts two minutes. The request that registers the
-- expense claim ends well inside them (the decision route's maxDuration, and
-- the library's own minute, lib/salary/report-claim.ts), so once a claim has
-- lapsed the request that held it is gone: a claim row it left without a
-- posted verifikat is a registration that stopped half-way, and nothing is
-- writing it any more. Such a row is removed by the next step that needs the
-- report free, unless it has been used meanwhile (paid out, put on a
-- payslip, or held by a bank payment): a used row is never removed, and the
-- report is approved with it.
CREATE FUNCTION public.decide_employee_expense_report(
  p_company_id uuid,
  p_report_id  uuid,
  p_actor      uuid,
  p_action     text,
  p_claimed_at timestamptz DEFAULT NULL,
  p_note       text DEFAULT NULL
)
  RETURNS jsonb
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path TO 'public'
AS $function$
DECLARE
  v_row    public.employee_expense_reports%ROWTYPE;
  v_now    timestamptz := clock_timestamp();
  v_claim  jsonb;
  v_state  text;
  v_lapsed boolean;
  v_approved_now boolean := false;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'FORBIDDEN: decide_employee_expense_report is called by the server only'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_action IS NULL OR p_action NOT IN ('claim', 'approve', 'release', 'reject') THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: unknown action %', p_action
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_actor IS NULL OR NOT EXISTS (
    SELECT 1
      FROM public.company_members cm
      JOIN public.companies c ON c.id = cm.company_id
     WHERE cm.company_id = p_company_id
       AND cm.user_id = p_actor
       AND cm.role IN ('owner', 'admin', 'member')
       AND c.archived_at IS NULL
  ) THEN
    RAISE EXCEPTION 'FORBIDDEN: no write access to company %', p_company_id
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  SELECT * INTO v_row
    FROM public.employee_expense_reports
   WHERE id = p_report_id
     AND company_id = p_company_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORT_NOT_FOUND: report % not found', p_report_id
      USING ERRCODE = 'no_data_found';
  END IF;
  -- An employee who also writes in the company does not approve or reject
  -- their own expense: someone else does. They withdraw a waiting report
  -- through their own employee door instead.
  IF v_row.requested_by = p_actor THEN
    RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORT_OWN: the person who reported the expense does not decide it'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- Read under the row lock, which waits for a registration that holds the
  -- report (expense_claims_employee_report_claim_held).
  v_claim := public.employee_expense_report_claim_state(v_row.company_id, v_row.id);
  v_state := v_claim ->> 'state';

  -- A claim row without a posted verifikat that nothing has used, left by an
  -- approval claim that has lapsed: the request that wrote it is gone (see
  -- above), so the row is removed here, by the step that needs the report
  -- free. Its verifikat, if one was started, was never posted, or was posted
  -- and reversed, and stays the entry it is. The delete asks again, of the
  -- row as it is now, that it is unpaid, on no payslip, in no bank payment
  -- and without a posted verifikat: a row that was used since the state was
  -- read stays, and the state is read again.
  IF v_state = 'incomplete'
     AND p_action IN ('claim', 'release', 'reject')
     AND (v_claim ->> 'claimed_at')::timestamptz < v_now - interval '2 minutes' THEN
    -- A posting of the row's verifikat that is landing right now is waited
    -- for here, so the delete below sees it: it asks again, of the row as it
    -- then is, that no posted verifikat is the row's.
    PERFORM 1
       FROM public.journal_entries je
      WHERE je.company_id = v_row.company_id
        AND je.source_type = 'expense_claim'
        AND je.source_id = (v_claim ->> 'expense_claim_id')::uuid
        FOR UPDATE;
    DELETE FROM public.expense_claims c
     WHERE c.id = (v_claim ->> 'expense_claim_id')::uuid
       AND c.company_id = v_row.company_id
       AND c.status = 'registered'
       AND c.payout_batch_id IS NULL
       AND NOT EXISTS (
         SELECT 1
           FROM public.salary_line_items sl
          WHERE sl.company_id = c.company_id
            AND sl.source_expense_claim_id = c.id
       )
       AND public.expense_claim_live_bank_payment(c.company_id, c.id) IS NULL
       AND NOT EXISTS (
         SELECT 1
           FROM public.journal_entries je
          WHERE je.company_id = c.company_id
            AND je.status = 'posted'
            AND (je.id = c.journal_entry_id
                 OR (je.source_type = 'expense_claim' AND je.source_id = c.id))
       );
    IF FOUND THEN
      v_state := 'none';
      -- A verifikat the stopped registration had drafted for the row is
      -- cancelled, as the app cancels a draft whose posting failed: a posting
      -- that arrives late finds no draft to post. A draft that cannot be
      -- cancelled stays the draft it is; the removal stands either way.
      BEGIN
        UPDATE public.journal_entries je
           SET status = 'cancelled'
         WHERE je.company_id = v_row.company_id
           AND je.source_type = 'expense_claim'
           AND je.source_id = (v_claim ->> 'expense_claim_id')::uuid
           AND je.status = 'draft';
      EXCEPTION WHEN OTHERS THEN
        RAISE LOG 'decide_employee_expense_report: the draft verifikat of removed claim % was not cancelled: %',
          v_claim ->> 'expense_claim_id', SQLERRM;
      END;
    ELSE
      v_claim := public.employee_expense_report_claim_state(v_row.company_id, v_row.id);
      v_state := v_claim ->> 'state';
    END IF;
  END IF;

  v_lapsed := v_row.status = 'approving' AND v_row.decided_at < v_now - interval '2 minutes';

  IF p_action = 'claim' THEN
    IF v_row.status NOT IN ('pending', 'approving') THEN
      RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORT_DECIDED: the report is already %', v_row.status
        USING ERRCODE = 'check_violation';
    END IF;
    -- A colleague's claim that has not lapsed, or this person's own while
    -- the claim it registered is still being written.
    IF v_row.status = 'approving' AND NOT v_lapsed
       AND (v_row.decided_by IS DISTINCT FROM p_actor OR v_state = 'incomplete') THEN
      RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORT_IN_PROGRESS: the report is being approved'
        USING ERRCODE = 'lock_not_available';
    END IF;
    -- A report whose receipt is gone is not approved: it can be rejected.
    -- Asked only while no claim that stays names the report: one that does
    -- is finished by 'approve', and nothing more is registered from it.
    IF v_state NOT IN ('registered', 'used') AND v_row.document_id IS NULL THEN
      RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORT_RECEIPT_MISSING: the report has no receipt'
        USING ERRCODE = 'check_violation';
    END IF;
    -- Nor is one whose receipt is the underlag of a posted verifikat
    -- already, other than the verifikat of the claim registered from this
    -- report: approving would book the same receipt twice. The receipt is
    -- the document itself, or another document of the company with the very
    -- same bytes (the same file sent in again after it was approved and
    -- booked, by anyone).
    IF v_state NOT IN ('registered', 'used') AND EXISTS (
      SELECT 1
        FROM public.document_attachments mine
        JOIN public.document_attachments d
          ON d.company_id = mine.company_id
         AND (d.id = mine.id OR d.sha256_hash = mine.sha256_hash)
        JOIN public.journal_entries je
          ON je.id = d.journal_entry_id
         AND je.company_id = d.company_id
       WHERE mine.id = v_row.document_id
         AND mine.company_id = v_row.company_id
         AND je.status = 'posted'
         AND NOT EXISTS (
           SELECT 1
             FROM public.expense_claims c
            WHERE c.company_id = v_row.company_id
              AND c.metadata ->> 'employee_expense_report_id' = v_row.id::text
              AND (je.id = c.journal_entry_id
                   OR (je.source_type = 'expense_claim' AND je.source_id = c.id))
         )
    ) THEN
      RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORT_RECEIPT_BOOKED: the receipt is the underlag of a posted verifikat already'
        USING ERRCODE = 'check_violation';
    END IF;

    IF v_row.status = 'pending' THEN
      UPDATE public.employee_expense_reports
         SET status = 'approving', decided_by = p_actor, decided_at = v_now, decision_note = NULL
       WHERE id = v_row.id
      RETURNING * INTO v_row;
    ELSIF v_lapsed THEN
      -- A lapsed claim, taken over: never released.
      UPDATE public.employee_expense_reports
         SET decided_by = p_actor,
             decided_at = v_now,
             decision_note = NULL,
             taken_over_at = COALESCE(v_row.taken_over_at, v_now)
       WHERE id = v_row.id
      RETURNING * INTO v_row;
    ELSE
      -- The holder asks again before the claim has lapsed (a registration
      -- that was refused, corrected and sent again): a new claim, at once.
      -- Its new time is what the next registration is bound to.
      UPDATE public.employee_expense_reports
         SET decided_at = v_now, decision_note = NULL
       WHERE id = v_row.id
      RETURNING * INTO v_row;
    END IF;
  ELSIF p_action = 'approve' THEN
    IF v_row.status = 'approved' THEN
      -- Approved already, by a decision that found the same claim first (two
      -- approvals at once, or a repeat): answered as it stands, nothing changes.
      NULL;
    ELSIF v_row.status <> 'approving' THEN
      RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORT_DECIDED: the report is %, not being approved', v_row.status
        USING ERRCODE = 'check_violation';
    ELSIF v_state NOT IN ('registered', 'used') THEN
      RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORT_NOT_REGISTERED: no registered expense claim names the report'
        USING ERRCODE = 'check_violation';
    ELSE
      -- Approved by the person whose registration stands: the one who
      -- registered the claim, also when someone else's request finishes an
      -- approval whose answer was lost.
      UPDATE public.employee_expense_reports
         SET status = 'approved',
             decided_by = COALESCE(
               (SELECT c.user_id
                  FROM public.expense_claims c
                 WHERE c.id = (v_claim ->> 'expense_claim_id')::uuid
                   AND c.company_id = v_row.company_id),
               p_actor),
             decided_at = v_now,
             decision_note = NULLIF(btrim(p_note), ''),
             expense_claim_id = (v_claim ->> 'expense_claim_id')::uuid
       WHERE id = v_row.id
      RETURNING * INTO v_row;
      v_approved_now := true;
    END IF;
  ELSIF p_action = 'release' THEN
    IF v_row.status <> 'approving'
       OR v_row.decided_by IS DISTINCT FROM p_actor
       OR p_claimed_at IS NULL
       OR v_row.decided_at IS DISTINCT FROM p_claimed_at THEN
      RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORT_IN_PROGRESS: the claim is no longer this one'
        USING ERRCODE = 'lock_not_available';
    END IF;
    IF v_row.taken_over_at IS NOT NULL THEN
      RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORT_IN_PROGRESS: a claim that took over a lapsed one is not released'
        USING ERRCODE = 'lock_not_available';
    END IF;
    -- A report an expense claim names never goes back to wait, where it
    -- could be rejected: with its posted verifikat, or used, it is approved,
    -- and while its registration may still be under way it stays as it is.
    IF v_state IN ('registered', 'used') THEN
      RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORT_CLAIM_REGISTERED: an expense claim is registered from the report; approve the report'
        USING ERRCODE = 'check_violation';
    ELSIF v_state = 'incomplete' THEN
      RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORT_IN_PROGRESS: the expense claim of the report is being registered'
        USING ERRCODE = 'lock_not_available';
    END IF;
    UPDATE public.employee_expense_reports
       SET status = 'pending', decided_by = NULL, decided_at = NULL, decision_note = NULL
     WHERE id = v_row.id
    RETURNING * INTO v_row;
  ELSE
    IF v_row.status = 'approving' THEN
      -- A live claim may be registering the expense claim right now.
      IF NOT v_lapsed THEN
        RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORT_BEING_APPROVED: the report is being approved and cannot be rejected yet'
          USING ERRCODE = 'lock_not_available';
      END IF;
      -- A rejected report never keeps a claim.
      IF v_state IN ('registered', 'used') THEN
        RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORT_CLAIM_REGISTERED: an expense claim is registered from the report; approve the report'
          USING ERRCODE = 'check_violation';
      ELSIF v_state = 'incomplete' THEN
        -- Not reached: a claim row is never newer than the report's claim,
        -- and a lapsed one's was removed above.
        RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORT_IN_PROGRESS: the expense claim of the report is being registered'
          USING ERRCODE = 'lock_not_available';
      END IF;
    ELSIF v_row.status <> 'pending' THEN
      RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORT_DECIDED: the report is already %', v_row.status
        USING ERRCODE = 'check_violation';
    END IF;
    UPDATE public.employee_expense_reports
       SET status = 'rejected', decided_by = p_actor, decided_at = v_now, decision_note = NULLIF(btrim(p_note), '')
     WHERE id = v_row.id
    RETURNING * INTO v_row;
  END IF;

  RETURN jsonb_build_object(
    'id', v_row.id,
    'employee_id', v_row.employee_id,
    'document_id', v_row.document_id,
    'expense_date', v_row.expense_date,
    'amount_sek', v_row.amount_sek,
    'description', v_row.description,
    'status', v_row.status,
    'decided_at', v_row.decided_at,
    'decided_by', v_row.decided_by,
    'approved_now', v_approved_now,
    'took_over', v_row.taken_over_at IS NOT NULL,
    'expense_claim_id', v_row.expense_claim_id,
    'claim_state', v_state
  );
END;
$function$;

COMMENT ON FUNCTION public.decide_employee_expense_report(uuid, uuid, uuid, text, timestamptz, text) IS
  'Decides an employee''s expense report under a row lock, server only: claim (pending -> approving, a lapsed claim taken over, or the holder''s own claim taken again; refused while the receipt is the underlag of another posted verifikat), approve (approving -> approved, once a registered expense claim names the report; an approved report is answered as it stands), release (approving -> pending, never after a takeover nor while a claim names the report), reject (pending -> rejected; a report whose approval claim has lapsed and that no registered claim names too). A claim row left without a posted verifikat by a lapsed approval claim is removed by claim, release and reject, unless it has been paid out, put on a payslip or taken into a bank payment: such a row stays and approves the report. The person who reported the expense decides none of these. claim_state in the answer: none, incomplete, used or registered (employee_expense_report_claim_state); approved_now: this call made the approval, whoever is named as its approver (the person whose registration stands).';

REVOKE ALL ON FUNCTION public.decide_employee_expense_report(uuid, uuid, uuid, text, timestamptz, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.decide_employee_expense_report(uuid, uuid, uuid, text, timestamptz, text)
  TO service_role;

NOTIFY pgrst, 'reload schema';
