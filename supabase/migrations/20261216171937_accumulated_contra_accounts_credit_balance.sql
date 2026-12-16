-- Accumulated av- and nedskrivningar of anläggningstillgångar carry a credit
-- normal balance on every chart.
--
-- BAS 10x8/10x9 to 12x8/12x9, not the förskott and pågående of 108x, 118x
-- and 128x, hold the accumulated av- and nedskrivningar: assets with a credit
-- balance. The rule's one definition is isAccumulatedContraAccount
-- (src/lib/bookkeeping/accumulated-contra-accounts.ts), read on the
-- first four digits; SQL cannot call it, so this backfill states the same
-- pattern once.
--
-- normal_balance is written at INSERT and never corrected afterwards
-- (updateAccount keeps it immutable), and two gaps wrote debit onto such
-- accounts:
--   - a number outside BAS 2026, such as 1239 from the pre-2026
--     installationer, went through a classifier that gave every class 1
--     account debit (the shared heuristic, the SIE create-accounts route and
--     the opening-balance import, which now all follow the rule);
--   - BAS accounts activated while the reference data still had them as
--     debit (1298 among them, corrected in September 2026).
--
-- normal_balance is a label: no report, RPC or trigger computes from it, so
-- no figure changes. The kontoplan, GET /accounts and the MCP tools show it.
--
-- Audited on purpose: audit_chart_of_accounts writes one audit_log row per
-- updated account, tagged as the system and this migration (the
-- 20260911190100 pattern), so it never reads as something the company's user
-- did. Explicit transaction so the SET LOCALs hold for the UPDATE.
-- Re-running is a no-op: the rows it sets are no longer debit.

BEGIN;

SET LOCAL gnubok.actor_type = 'system';
SET LOCAL gnubok.actor_label = 'migration 20261216171937 accumulated_contra_accounts_credit_balance';

UPDATE public.chart_of_accounts
SET normal_balance = 'credit',
    updated_at = now()
WHERE normal_balance = 'debit'
  AND account_type = 'asset'
  AND left(account_number, 4) ~ '^1[012][0-79][89]$';

COMMIT;
