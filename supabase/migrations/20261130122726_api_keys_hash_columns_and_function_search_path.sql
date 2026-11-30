-- Two privilege changes, no function body and no policy changes.
-- Tests: tests/pg/api-keys-hash-columns.pg.test.ts,
--        tests/pg/function-search-path.pg.test.ts
--
-- 1. api_keys: the credential hash columns are withheld from end-user roles.
--
--   key_hash, previous_key_hash                      hash of the API key
--   refresh_token_hash, previous_refresh_token_hash  hash of the OAuth
--                                                    refresh token
--
-- Mechanism: column privileges, as 20260929173432 does for the other
-- credential columns. Table-level SELECT is revoked from anon and
-- authenticated, and authenticated gets SELECT back on every other column,
-- read from the catalog at apply time. Rows are still filtered by the
-- api_keys_select policy (own keys, or every key of a company the caller
-- administers), which is unchanged. INSERT, UPDATE and DELETE grants are
-- unchanged. The hashes are read and matched by the service role and the
-- SECURITY DEFINER key functions only; no session read selects them.
--
-- A column added to api_keys later is not readable by authenticated until
-- its migration grants it, and a session select('*') on api_keys is refused
-- (Postgres checks every column the star expands to).
-- tests/pg/api-keys-hash-columns.pg.test.ts fails in both directions.

DO $$
DECLARE
  withheld constant text[] := ARRAY[
    'key_hash',
    'refresh_token_hash',
    'previous_key_hash',
    'previous_refresh_token_hash'
  ];
  missing text[];
  granted text;
BEGIN
  -- A misspelled column name would silently withhold nothing: refuse it.
  SELECT array_agg(w) INTO missing
  FROM unnest(withheld) AS w
  WHERE NOT EXISTS (
    SELECT 1
    FROM pg_attribute a
    WHERE a.attrelid = 'public.api_keys'::regclass
      AND a.attname::text = w
      AND a.attnum > 0
      AND NOT a.attisdropped
  );
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'withheld column(s) % not found on public.api_keys', missing;
  END IF;

  SELECT string_agg(quote_ident(a.attname::text), ', ' ORDER BY a.attnum) INTO granted
  FROM pg_attribute a
  WHERE a.attrelid = 'public.api_keys'::regclass
    AND a.attnum > 0
    AND NOT a.attisdropped
    AND a.attname::text <> ALL (withheld);

  REVOKE SELECT ON public.api_keys FROM anon, authenticated;
  EXECUTE format('GRANT SELECT (%s) ON public.api_keys TO authenticated', granted);

  -- The after-state, read back: no end-user role reads a hash.
  IF EXISTS (
    SELECT 1
    FROM unnest(withheld) AS w
    CROSS JOIN unnest(ARRAY['anon', 'authenticated']) AS r
    WHERE has_column_privilege(r, 'public.api_keys', w, 'SELECT')
  ) THEN
    RAISE EXCEPTION 'public.api_keys: a hash column is still readable by anon or authenticated';
  END IF;
END
$$;

-- 2. search_path pinned to public on functions that had none.
--
-- Each body below names its tables and functions with the public schema or
-- uses pg_catalog built-ins only, so pinning search_path to public resolves
-- every name as before. Only the configuration changes; the bodies, owners
-- and grants stay as they are.
--
-- Left without a pinned search_path, unchanged by this migration:
--   - the functions of 20240101000017 (enforce_retention_journal_entries)
--     and every other trigger function that refuses a write (immutability,
--     retention, lock date, freeze and consistency checks), which are changed
--     only by their own reviewed migrations;
--   - the LANGUAGE sql functions is_transaction_booked, ledger_located_entries,
--     ledger_period_account_days, ledger_period_dimension_days,
--     org_number_key, party_org_key and rot_rut_customer_outstanding: a SET
--     clause stops the planner from inlining a SQL function, and their
--     bodies already qualify every table and function with public.
-- tests/pg/function-search-path.pg.test.ts lists them and fails on any other
-- function without a pinned search_path.

-- Trigger functions that derive or write data.
ALTER FUNCTION public.assign_specification_number() SET search_path = public;
ALTER FUNCTION public.categorization_templates_sync_mode() SET search_path = public;
ALTER FUNCTION public.complete_annual_report_version_signing() SET search_path = public;
ALTER FUNCTION public.invoices_derive_remaining_amount() SET search_path = public;
ALTER FUNCTION public.release_webshop_order_on_invoice_cancel() SET search_path = public;
ALTER FUNCTION public.serialize_annual_report_signature_signing() SET search_path = public;
ALTER FUNCTION public.write_audit_log() SET search_path = public;

-- Helpers.
ALTER FUNCTION public.generate_inbox_local_part(text) SET search_path = public;
ALTER FUNCTION public.ledger_key(text) SET search_path = public;
ALTER FUNCTION public.normalize_counterparty_key(text) SET search_path = public;
ALTER FUNCTION public.normalize_org_number(text) SET search_path = public;

-- The PostgREST pre-request hook. The statement_timeout it sets with
-- set_config(..., true) outlives the call: a function's SET clause restores
-- only the settings it names.
ALTER FUNCTION public.pre_request_statement_timeout() SET search_path = public;

NOTIFY pgrst, 'reload schema';
