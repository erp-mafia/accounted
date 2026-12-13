-- A cash account names a bank connection of its own company.
-- pg-test: tests/pg/own-company-references.pg.test.ts
--
-- The same key as an invoice's on its customer, and made the same way
-- (20261211062140): the same name and ON DELETE action as the key it
-- replaces, added NOT VALID and validated in 20261211063100, with both locks
-- taken before the first change. bank_connections holds a few rows per
-- company, so what the key points at is built here, at once.
DO $$
BEGIN
  PERFORM set_config('lock_timeout', '500ms', true);
  FOR attempt IN 1..20 LOOP
    BEGIN
      LOCK TABLE public.cash_accounts, public.bank_connections IN ACCESS EXCLUSIVE MODE;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 20 THEN
        RAISE;
      END IF;
      PERFORM pg_sleep(1);
    END;
  END LOOP;

  ALTER TABLE public.cash_accounts
    DROP CONSTRAINT cash_accounts_bank_connection_id_fkey;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'bank_connections_id_company_id_key'
      AND conrelid = 'public.bank_connections'::regclass
  ) THEN
    ALTER TABLE public.bank_connections
      ADD CONSTRAINT bank_connections_id_company_id_key UNIQUE (id, company_id);
  END IF;

  -- Only the connection is cleared: the account stays its company's.
  ALTER TABLE public.cash_accounts
    ADD CONSTRAINT cash_accounts_bank_connection_id_fkey
    FOREIGN KEY (bank_connection_id, company_id)
    REFERENCES public.bank_connections (id, company_id)
    ON DELETE SET NULL (bank_connection_id) NOT VALID;
END;
$$;

NOTIFY pgrst, 'reload schema';
