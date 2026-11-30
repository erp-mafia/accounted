-- =============================================================================
-- dividends: one verifikat is the decision or the payout of one dividend
--
-- A posted verifikat named as a dividend's payout_entry_id (or
-- decision_entry_id) by two dividends that are not cancelled is the same
-- money counted twice: KU31 reports its recipients twice. The register checks
-- it before linking (lib/bolaget/capital/dividends.ts: payDividend's link,
-- recordLedgerDividend); these partial unique indexes hold the line when two
-- calls race. A cancelled dividend leaves the index, so a verifikat it named
-- can be named again.
--
-- dividends is a small table (one row per decision), so the indexes are
-- built in place.
--
-- pg-test: tests/pg/capital-events.pg.test.ts
-- =============================================================================

SELECT set_config('lock_timeout', '5s', true);

CREATE UNIQUE INDEX IF NOT EXISTS dividends_payout_entry_unique
  ON public.dividends (payout_entry_id)
  WHERE payout_entry_id IS NOT NULL AND status <> 'cancelled';

CREATE UNIQUE INDEX IF NOT EXISTS dividends_decision_entry_unique
  ON public.dividends (decision_entry_id)
  WHERE decision_entry_id IS NOT NULL AND status <> 'cancelled';
