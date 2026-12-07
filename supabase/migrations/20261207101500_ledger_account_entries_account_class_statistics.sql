-- compute_prior_opening_balances: the planner learns how many of a company's
-- locator rows sit on the balance-sheet accounts.
--
-- What happened. A derived opening balance (a fiscal year without a linked
-- IB verifikat) of a company with at least ledger_entry_sums_min_left_out()
-- left-out entries before the year (reversed verifikat, their stornos, IB
-- verifikat) reads their sums from the locator (20261201170100):
-- left_out_entries joined to the company's ledger_account_entries rows on
-- journal_entry_id, kept to the balance-sheet accounts with
-- substr(account_number, 1, 1) BETWEEN '1' AND '2'. Postgres has no
-- statistics on that expression, so it takes the filter to keep 0.5 % of the
-- company's locator rows (its default for a range on an expression), and a
-- company the statistics do not list by name is sized at the average. It
-- expects a dozen locator rows, for which a nested loop over them costs the
-- same as a hash join, and takes the nested loop: every left-out verifikat
-- is compared with every locator row of the company. For a company that
-- undid an import with stornos (thousands of left-out verifikat beside tens
-- of thousands of locator rows) that is tens of millions of comparisons: the
-- balance sheet, the income statement and the general ledger ran past the
-- 8 s statement timeout, and any report that reads the trial balance waited
-- seconds.
--
-- What changes. Statistics on the expression: ANALYZE samples the first
-- character of the locator's account numbers, so the filter is costed at the
-- share it really keeps (about two thirds of the rows), and with hundreds or
-- thousands of locator rows expected the hash join the function was written
-- for (20261201170100: "joined by hash") is by far the cheaper plan. On a
-- local copy shaped like production's statistics (about 12 million locator
-- rows over 1 750 companies, and a company with tens of thousands of locator
-- rows and a few thousand left-out verifikat that the statistics do not list
-- yet) the call went from the nested loop to the hash join; the pull request
-- has both plans and timings.
--
-- Nothing else reads this expression on ledger_account_entries, so no other
-- plan moves. The function is unchanged, so are its rows: only the plan
-- differs. The ANALYZE fills the statistics now instead of at the table's
-- next automatic analyze, which keeps them current from then on.
--
-- Locks: CREATE STATISTICS and ANALYZE take SHARE UPDATE EXCLUSIVE on the
-- table, which postings and reads do not wait for; a running VACUUM or
-- ANALYZE of the table would make this file wait, so it gives up after 5 s
-- instead and the next run applies it.
--
-- pg-test: tests/pg/ledger-account-entries-class-statistics.pg.test.ts

SET lock_timeout = '5s';

CREATE STATISTICS IF NOT EXISTS public.ledger_account_entries_account_class
  ON (substr(account_number, 1, 1))
  FROM public.ledger_account_entries;

COMMENT ON STATISTICS public.ledger_account_entries_account_class IS
  'How the first character of the account number (the account class) spreads over the locator rows, so that compute_prior_opening_balances'' balance-sheet filter substr(account_number, 1, 1) BETWEEN ''1'' AND ''2'' is costed at its real share and its left-out join stays a hash join (20261207101500).';

ANALYZE public.ledger_account_entries;

RESET lock_timeout;
