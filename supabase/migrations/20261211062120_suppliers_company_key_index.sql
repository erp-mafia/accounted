-- suppliers: a supplier by its id and its company, which the supplier
-- invoices' key of 20261211062150 points at. Built as the customers' index is
-- (20261211062110).
-- pg-test: covered-by tests/pg/own-company-references.pg.test.ts

SET statement_timeout = 0;

SET lock_timeout = '5s';

DROP INDEX IF EXISTS public.suppliers_id_company_id_key;

RESET lock_timeout;

CREATE UNIQUE INDEX CONCURRENTLY suppliers_id_company_id_key
  ON public.suppliers (id, company_id);

RESET statement_timeout;
