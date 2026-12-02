-- =============================================================================
-- capital_changes: a booking claims its step before the engine posts
--
-- bookCapitalChange (lib/bolaget/capital/capital-changes.ts) posts a
-- nyemission's payment or a change's registration and writes the verifikat
-- id after. Two approvals racing each other could both post. booking_claim
-- is the step a booking holds while it posts: set by a conditional update
-- that only one call wins (booking_claim IS NULL and the step's verifikat not
-- written), cleared with the verifikat id, or released when the engine
-- refused to post. A claim left set means a verifikat was posted and not
-- marked; nothing posts the step again.
--
-- pg-test: tests/pg/capital-events.pg.test.ts
-- =============================================================================

SELECT set_config('lock_timeout', '5s', true);

ALTER TABLE public.capital_changes
  ADD COLUMN IF NOT EXISTS booking_claim text;

ALTER TABLE public.capital_changes
  DROP CONSTRAINT IF EXISTS capital_changes_booking_claim_step;
ALTER TABLE public.capital_changes
  ADD CONSTRAINT capital_changes_booking_claim_step
  CHECK (booking_claim IS NULL OR booking_claim IN ('payment', 'registration'));

COMMENT ON COLUMN public.capital_changes.booking_claim IS
  'The step (payment, registration) a booking holds while the engine posts it; null when none.';

NOTIFY pgrst, 'reload schema';
