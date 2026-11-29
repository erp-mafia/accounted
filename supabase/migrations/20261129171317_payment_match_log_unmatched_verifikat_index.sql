-- payment_match_log: the koppla-bort history found by the verifikat it names.
--
-- A rättelse that gives a posted verifikat its bank line, or moves its date,
-- runs the bank matcher for it, unless somebody once unlinked it from a bank
-- row (lib/reconciliation/voucher-bank-link.ts, wasUnlinkedFromBankRow).
-- That asks the log for an 'unmatched' row with no reason (an ignore's
-- release carries one) that names the verifikat, in two ways:
--   previous_state->>'journal_entry_id' = the verifikat (the row's pointer),
--   previous_state @> {"journal_entry_ids": [the verifikat]} (a split row).
-- Most rows of the log carry no company_id, so the question is asked by the
-- verifikat's id across the log, and with no index on action or
-- previous_state each rättelse read the whole log twice: an append-only table
-- with seven years' retention.
--
-- Two partial indexes over the 'unmatched' rows with no reason, a small part
-- of the log: a btree on the pointer and a jsonb_path_ops GIN for the
-- containment. Both queries name the indexes' predicate, so each is an index
-- read whatever the log's size. The code needs neither: before they exist the
-- same queries read the table.
--
-- Built CONCURRENTLY so matching keeps writing to the log during the build;
-- the CLI that applies migrations runs it outside the migration's
-- transaction, and a half-built index left by a cancelled run is dropped
-- first (on a normal run the drop finds nothing).
--
-- pg-test: tests/pg/payment-match-log-unmatched-index.pg.test.ts (the plans
-- of both reads use the indexes).

DROP INDEX IF EXISTS public.payment_match_log_unmatched_entry_idx;
DROP INDEX IF EXISTS public.payment_match_log_unmatched_entry_ids_idx;

CREATE INDEX CONCURRENTLY payment_match_log_unmatched_entry_idx
  ON public.payment_match_log ((previous_state->>'journal_entry_id'))
  WHERE action = 'unmatched' AND (previous_state->>'reason') IS NULL;

CREATE INDEX CONCURRENTLY payment_match_log_unmatched_entry_ids_idx
  ON public.payment_match_log USING gin (previous_state jsonb_path_ops)
  WHERE action = 'unmatched' AND (previous_state->>'reason') IS NULL;
