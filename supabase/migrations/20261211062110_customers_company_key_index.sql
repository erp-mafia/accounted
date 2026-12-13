-- customers: a customer by its id and its company, which the invoices' key of
-- 20261211062140 points at.
-- pg-test: covered-by tests/pg/own-company-references.pg.test.ts
--
-- The id alone is unique already, so no row can stand in the way of the build.
--
-- Built CONCURRENTLY so that customers are saved meanwhile; the CLI that
-- applies migrations runs it outside the migration's transaction, and a
-- half-built index left by a cancelled run is dropped first (on a normal run
-- the drop finds nothing). As in 20261126000100, the timeout is lifted for
-- the build and restored after, and the drop gives up within seconds instead
-- of holding the table behind a long transaction.

SET statement_timeout = 0;

SET lock_timeout = '5s';

DROP INDEX IF EXISTS public.customers_id_company_id_key;

RESET lock_timeout;

CREATE UNIQUE INDEX CONCURRENTLY customers_id_company_id_key
  ON public.customers (id, company_id);

RESET statement_timeout;
