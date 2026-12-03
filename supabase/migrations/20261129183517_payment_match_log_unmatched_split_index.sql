-- payment_match_log: the koppla-bort history's split rows, found by a
-- verifikat they name.
--
-- A rättelse asks the log whether somebody once unlinked the verifikat from a
-- bank row (lib/reconciliation/voucher-bank-link.ts, wasUnlinkedFromBankRow).
-- 20261129171317 serves the pointer read. This index serves the other read:
-- an 'unmatched' row with no reason that names the verifikat among a split
-- row's journal_entry_ids,
--   previous_state @> {"journal_entry_ids": [the verifikat]}.
-- Without it that read could only scan every 'unmatched' row with no reason,
-- for every company. Each koppla bort adds one such row, so any user could
-- grow the slice that every rättelse reads. A GIN index finds the rows that
-- name the verifikat, however large the slice grows.
-- The code needs no index: before it exists the same query reads the table.
--
-- Built CONCURRENTLY, one build per migration as in this repo's other index
-- migrations, so matching keeps writing to the log during the build. A
-- half-built index left by a cancelled run is dropped first (on a normal run
-- the drop finds nothing).
--
-- pg-test: tests/pg/payment-match-log-unmatched-index.pg.test.ts (the split
-- read's plan uses this index and never the pointer index's slice).

DROP INDEX IF EXISTS public.payment_match_log_unmatched_entry_ids_idx;

CREATE INDEX CONCURRENTLY payment_match_log_unmatched_entry_ids_idx
  ON public.payment_match_log USING gin (previous_state jsonb_path_ops)
  WHERE action = 'unmatched' AND (previous_state->>'reason') IS NULL;
