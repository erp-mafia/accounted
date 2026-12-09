-- Bolagsverket team notices: one row per one-time notice already claimed.
-- pg-test: tests/pg/bolagsverket-team-notices.pg.test.ts
--
-- Bolagsverket asked, when it approved the filing software, to be told when
-- the first customer files in production. After Bolagsverket confirms a prod
-- upload, the server (extensions/general/bolagsverket/lib/first-filing-notice.ts)
-- claims the notice here with INSERT and mails the team only when its insert
-- went in: the primary key makes the claim once-only across concurrent
-- uploads, whatever order their submission rows become visible in.
--
--   notice              submission_id
--   first_prod_filing   arsredovisning_submissions.id of the claiming upload
--
-- The claim is not read from arsredovisning_submissions: a company member may
-- insert and update their company's submission rows (RLS), so a row there
-- cannot decide a notice for every company. submission_id has no foreign key:
-- the claim is a record of what was reported and must not stand in the way of
-- deleting a company.
--
-- Access: service role only. RLS on with no policies and no grants for anon
-- or authenticated, like peppol_alerts: the server is the only reader and
-- writer, and a member can neither claim nor suppress a notice.
CREATE TABLE public.bolagsverket_team_notices (
  notice        text PRIMARY KEY CHECK (notice IN ('first_prod_filing')),
  submission_id uuid NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.bolagsverket_team_notices IS
  'One row = one one-time team notice about Bolagsverket filing already claimed (first_prod_filing: the first upload Bolagsverket confirmed in production). The server claims with INSERT and mails only when the insert went in. Service role only.';

ALTER TABLE public.bolagsverket_team_notices ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.bolagsverket_team_notices FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.bolagsverket_team_notices TO service_role;
