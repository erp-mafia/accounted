-- =============================================================================
-- A company's own booking templates are changed by those who keep its books
--
-- booking_template_library gets aa_enforce_company_writer_role, the table-level
-- writer guard the other company tables carry (20260902093000): an end-user
-- session needs the role owner, admin or member in the company of the row.
--
-- Every session write comes from /api/settings/booking-templates/*, which
-- declares requireWrite, and no database function writes to the table, so those
-- who write there see no change. A template the byrå shares and a system
-- template have no company: the guard leaves them to the table's own policies.
-- Service role, cron, migrations and trigger cascades pass as before.
-- pg-test: tests/pg/booking-template-writer-role.pg.test.ts
-- =============================================================================

-- Fail the migration instead of queueing reads behind a long transaction.
SELECT set_config('lock_timeout', '5s', true);

DROP TRIGGER IF EXISTS aa_enforce_company_writer_role ON public.booking_template_library;
CREATE TRIGGER aa_enforce_company_writer_role
  BEFORE INSERT OR UPDATE OR DELETE ON public.booking_template_library
  FOR EACH ROW EXECUTE FUNCTION public.enforce_company_writer_role();
