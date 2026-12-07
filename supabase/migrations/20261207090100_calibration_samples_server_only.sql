-- The auto-booking calibration corpus is written by the server only.
--
-- categorize_calibration_samples took an insert from any signed-in session
-- (20260922173222: WITH CHECK (true), with the route in front trusted to
-- check). The route's checks bind only the route: a membership in the
-- company, not the invoicing role, not a sandbox, and a company that pools
-- its data. Through the Data API any signed-in user, an anonymous sandbox
-- session included, could add rows of any shape the CHECK constraints allow,
-- and a fit run on the corpus (scripts/fit-categorize-calibration.ts) would
-- read them as real bookings.
--
-- POST /api/agent/categorize/outcome, the only writer, now inserts with the
-- service role after its checks, so no session needs the table at all: the
-- insert policy goes, and anon and authenticated lose every privilege on it.
-- RLS stays on with no policy, the shape of the other service-role-only
-- tables. The fit script reads with the service role, as before. No row is
-- touched.
--
-- pg-test: covered-by tests/pg/categorize-calibration-samples.pg.test.ts

DROP POLICY IF EXISTS "categorize_calibration_samples_insert"
  ON public.categorize_calibration_samples;

REVOKE ALL ON TABLE public.categorize_calibration_samples FROM anon, authenticated;

COMMENT ON TABLE public.categorize_calibration_samples IS
  'Anonymous auto-booking confidence telemetry: model score vs whether the proposed BAS account was the one booked. Carries no company_id and no free text, so it is not tenant data and needs no per-company consent. Append-only; written by POST /api/agent/categorize/outcome with the service role after its checks, read by the service role only. No session role holds a privilege on it.';
