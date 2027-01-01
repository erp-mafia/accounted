-- The party register and four tables of records are written only by those who
-- keep the books: owner, admin and member.
--
-- 20260902093000 attached enforce_company_writer_role to the company tables
-- that existed then, and tables added later attach it in their own migration.
-- These did not, and their write policies ask for a membership:
--   * parties, party_facts, party_identities, party_decisions (20260902160000)
--     and counterparty_aliases (20260908160000);
--   * salary_payment_files (20260919105035), vacation_liability_remeasurements
--     (20261027213121), arkiv_findings (20260915200000) and
--     booking_template_usage.
--
-- Each gets the same table-level guard as the other company tables: an
-- end-user session that is not owner, admin or member of the company inserts,
-- updates or deletes no row. Service role, cron, migrations and trigger
-- cascades (link_party_on_role_write, foreign keys) pass as before.
--
-- Every session write to these tables comes from a route that declares
-- requireWrite or requireAdmin, so writers see no change:
--   * parties and its children: /api/parties/* (the register search
--     GET /api/parties/[id]/enrich/candidates now declares it too, because it
--     keeps a model reading as a fact), /api/bolaget/*, the SIE import and the
--     provider migration;
--   * salary_payment_files: the payment file routes of a salary run;
--   * vacation_liability_remeasurements: booking a salary run and the vacation
--     liability routes;
--   * arkiv_findings: POST /api/arkiv/findings/[id];
--   * booking_template_usage: POST /api/settings/booking-templates/[id]/touch.
-- The crons, v1 and MCP run on the service role.
--
-- The policies and the enforcement triggers of migration 017 are not touched.
--
-- pg-test: covered-by tests/pg/writer-roles-parties-and-records.pg.test.ts

-- Fail the migration instead of queueing reads behind a long transaction.
SELECT set_config('lock_timeout', '5s', true);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'parties', 'party_facts', 'party_identities', 'party_decisions', 'counterparty_aliases',
    'salary_payment_files', 'vacation_liability_remeasurements', 'arkiv_findings', 'booking_template_usage'
  ] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS aa_enforce_company_writer_role ON public.%I', t);
    EXECUTE format(
      'CREATE TRIGGER aa_enforce_company_writer_role BEFORE INSERT OR UPDATE OR DELETE ON public.%I '
      'FOR EACH ROW EXECUTE FUNCTION public.enforce_company_writer_role()', t);
  END LOOP;
END $$;
