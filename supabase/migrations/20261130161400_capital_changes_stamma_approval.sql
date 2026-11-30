-- =============================================================================
-- capital_changes: the stämma's approval of a nyemission the board decided
--
-- The board may decide a nyemission subject to the bolagsstämma's later
-- approval (ABL 13 kap. 31 §), or under its authorisation (13 kap. 35 §).
-- New shares from a decision subject to approval are not entered in the
-- aktiebok until the stämma has approved it (13 kap. 32 § second paragraph).
-- stamma_approved_on is the day of the stämma that approved or authorised
-- the board's decision; createCapitalChange (lib/bolaget/capital/
-- capital-changes.ts) enters a board decision's allotment in the aktiebok only
-- when it is given, and never on a day before it.
--
-- pg-test: tests/pg/capital-events.pg.test.ts
-- =============================================================================

SELECT set_config('lock_timeout', '5s', true);

ALTER TABLE public.capital_changes
  ADD COLUMN IF NOT EXISTS stamma_approved_on date;

ALTER TABLE public.capital_changes
  DROP CONSTRAINT IF EXISTS capital_changes_stamma_approval_board_only;
ALTER TABLE public.capital_changes
  ADD CONSTRAINT capital_changes_stamma_approval_board_only
  CHECK (stamma_approved_on IS NULL OR (kind = 'nyemission' AND decided_by = 'styrelse'));

COMMENT ON COLUMN public.capital_changes.stamma_approved_on IS
  'A nyemission the board decided: the day the bolagsstämma approved (ABL 13:31-32) or authorised (13:35) it.';

NOTIFY pgrst, 'reload schema';
