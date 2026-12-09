-- The first-filing notice per framework.
-- pg-test: tests/pg/bolagsverket-team-notices.pg.test.ts
--
-- The first upload Bolagsverket confirms in production is told to the team
-- (extensions/general/bolagsverket/lib/first-filing-notice.ts). A K3 filing
-- now claims a notice of its own, read from the årsredovisning's taxonomy
-- entry point, so the first K3 filing is told whatever K2 filed before it.
-- K2 keeps the key it always had:
--
--   notice                submission_id
--   first_prod_filing     the first K2 upload (unchanged)
--   first_prod_filing_k3  the first K3 upload
--
-- Redefines the CHECK of 20261209093117_bolagsverket_team_notices with the
-- K3 key added. The table holds at most one row per notice and is written
-- only by the server's service role after a production upload, so the brief
-- lock the constraint swap takes is waited for at most 5 s.

SELECT set_config('lock_timeout', '5s', true);

-- One statement, so the old check is never dropped without the new one,
-- whether or not the runner wraps the file in a transaction.
ALTER TABLE public.bolagsverket_team_notices
  DROP CONSTRAINT bolagsverket_team_notices_notice_check,
  ADD CONSTRAINT bolagsverket_team_notices_notice_check CHECK (notice IN (
    'first_prod_filing',
    'first_prod_filing_k3'
  ));

COMMENT ON TABLE public.bolagsverket_team_notices IS
  'One row = one one-time team notice about Bolagsverket filing already claimed, per framework (first_prod_filing: the first K2 upload Bolagsverket confirmed in production; first_prod_filing_k3: the first K3 one). The server claims with INSERT and mails only when the insert went in. Service role only.';
