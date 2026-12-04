-- Invoice numbers keep the width of their series.
--
-- generate_invoice_number printed every number with at least three digits
-- (LPAD to 3). A company whose series came from another system without
-- leading zeros (1 to 24) got 025 as its first own invoice: the value
-- continued the series, the printed form did not.
--
-- From here the next number is printed as wide as the series' highest number
-- (its digits after the prefix): 24 is followed by 25, 024 by 025, 0024 by
-- 0025. A series with no number yet keeps three digits (001), as before. A
-- highest number without leading zeros never gets one added, since the next
-- value has at least as many digits. When the highest value is written both
-- ways (24 and 024, pairs from before 20261012161600), the padded form
-- decides, which is how such a series has been issued until now.
--
-- invoice_number_series_position returns the width as a third column, so
-- generate_invoice_number and invoice_number_series_status (the preview, the
-- confirm before issuing, the settings check) read one definition of the
-- series. The status and the PT409 refusal carry it as `width`, so the app
-- prints the highest number and the number that continues the series the
-- way the series writes them.
--
-- The functions are restated in full from 20261012161600; only the width is
-- new.
--
-- pg-test: tests/pg/invoice-number-series.pg.test.ts

-- ---------------------------------------------------------------------------
-- 1. Where a series stands, and how wide it writes its numbers
-- ---------------------------------------------------------------------------

-- The return type gains a column, which CREATE OR REPLACE cannot do. The two
-- callers below look the function up by name when they run.
DROP FUNCTION IF EXISTS public.invoice_number_series_position(uuid, text, bigint, boolean);

CREATE FUNCTION public.invoice_number_series_position(
  p_company_id uuid,
  p_prefix text,
  p_counter bigint,
  p_proforma boolean
)
RETURNS TABLE (next_value bigint, highest_value bigint, width integer)
LANGUAGE sql
STABLE
SET search_path = ''
AS $function$
  WITH series AS (
    SELECT
      substr(i.invoice_number, length(p_prefix) + 1) AS digits,
      substr(i.invoice_number, length(p_prefix) + 1)::numeric AS v,
      -- Accounted's own year-style numbers (20260510120000 dropped the
      -- year): the last one in prod was issued 2026-05-09.
      (i.created_at < timestamptz '2026-05-11 00:00:00+00'
        AND substr(i.invoice_number, length(p_prefix) + 1) ~ '^20[0-9]{2}[0-9]{3,}$') AS closed
    FROM public.invoices i
    WHERE i.company_id = p_company_id
      AND i.invoice_number IS NOT NULL
      AND CASE
            WHEN p_proforma THEN i.document_type = 'proforma'
            ELSE COALESCE(i.document_type, 'invoice') = 'invoice'
          END
      AND starts_with(i.invoice_number, p_prefix)
      AND substr(i.invoice_number, length(p_prefix) + 1) ~ '^[0-9]{1,15}$'
  ),
  used AS (
    SELECT DISTINCT v FROM series WHERE v >= p_counter
  ),
  -- A run of consecutive used values starting at the counter has
  -- v - row_number() = counter - 1 on every row.
  run AS (
    SELECT v, v - row_number() OVER (ORDER BY v) AS grp FROM used
  )
  SELECT
    CASE
      WHEN NOT EXISTS (SELECT 1 FROM used WHERE v = p_counter) THEN p_counter
      ELSE (SELECT max(v) + 1 FROM run WHERE grp = p_counter - 1)::bigint
    END AS next_value,
    (SELECT max(v) FROM series WHERE NOT closed)::bigint AS highest_value,
    COALESCE(
      (SELECT length(s.digits) FROM series s
       WHERE NOT s.closed
       ORDER BY s.v DESC, length(s.digits) DESC
       LIMIT 1),
      3
    )::integer AS width
$function$;

COMMENT ON FUNCTION public.invoice_number_series_position(uuid, text, bigint, boolean) IS
  'Where a company''s own invoice series stands for a given prefix and counter: next_value is the first value from the counter on that no invoice uses, highest_value the highest value in the series (Accounted''s own year-style numbers from before 2026-05-11 left out), width the digits of the highest number as written (3 when the series has none), which the next number is padded to. Internal: called by generate_invoice_number and invoice_number_series_status.';

REVOKE ALL ON FUNCTION public.invoice_number_series_position(uuid, text, bigint, boolean)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.invoice_number_series_position(uuid, text, bigint, boolean)
  TO service_role;

-- ---------------------------------------------------------------------------
-- 2. Issuing
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.generate_invoice_number(
  p_company_id uuid,
  p_invoice_id uuid,
  p_document_type text DEFAULT 'invoice'
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_existing text;
  v_proforma boolean := COALESCE(p_document_type = 'proforma', false);
  v_prefix text;
  v_counter integer;
  v_next bigint;
  v_highest bigint;
  v_width integer;
  v_final text;
  v_trusted boolean;
BEGIN
  -- Fail-closed authorization gate, unchanged from 20260901100000: without a
  -- membership row only service_role or a direct non-PostgREST connection
  -- with no auth.uid() is trusted.
  v_trusted := auth.uid() IS NULL
    AND (
      COALESCE(auth.role(), '') = 'service_role'
      OR (auth.role() IS NULL AND session_user <> 'authenticator')
    );

  IF NOT v_trusted AND NOT EXISTS (
    SELECT 1 FROM public.company_members
    WHERE user_id = auth.uid() AND company_id = p_company_id
  ) THEN
    RAISE EXCEPTION 'unauthorized: caller is not a member of company %', p_company_id
      USING ERRCODE = '42501';
  END IF;

  SELECT invoice_number INTO v_existing
  FROM public.invoices
  WHERE id = p_invoice_id AND company_id = p_company_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invoice % not found in company %', p_invoice_id, p_company_id;
  END IF;

  IF v_existing IS NOT NULL THEN
    RETURN v_existing;
  END IF;

  -- The settings row is the company's numbering lock: one issuer at a time.
  SELECT
    CASE WHEN v_proforma THEN 'PF-' ELSE COALESCE(cs.invoice_prefix, '') END,
    CASE WHEN v_proforma THEN cs.next_proforma_number ELSE cs.next_invoice_number END
  INTO v_prefix, v_counter
  FROM public.company_settings cs
  WHERE cs.company_id = p_company_id
  FOR UPDATE;

  IF v_counter IS NULL THEN
    RAISE EXCEPTION 'Company settings not found for company %', p_company_id;
  END IF;

  SELECT pos.next_value, pos.highest_value, pos.width INTO v_next, v_highest, v_width
  FROM public.invoice_number_series_position(p_company_id, v_prefix, v_counter, v_proforma) pos;

  -- A higher number already exists: the next one would land inside or under
  -- the series. Nothing is written, so nothing is used up.
  IF v_highest IS NOT NULL AND v_highest > v_next THEN
    RAISE EXCEPTION 'INVOICE_NUMBER_SERIES_BEHIND'
      USING ERRCODE = 'PT409',
            DETAIL = pg_catalog.json_build_object(
              'prefix', v_prefix,
              'next_invoice_number', v_counter,
              'highest_number', v_highest,
              'first_allowed', v_highest + 1,
              'width', v_width
            )::text;
  END IF;

  IF v_next >= 2147483647 THEN
    RAISE EXCEPTION 'Invoice number series of company % is exhausted', p_company_id;
  END IF;

  v_final := v_prefix || LPAD(v_next::text, GREATEST(v_width, length(v_next::text)), '0');

  IF v_proforma THEN
    UPDATE public.company_settings
    SET next_proforma_number = v_next + 1, updated_at = now()
    WHERE company_id = p_company_id;
  ELSE
    UPDATE public.company_settings
    SET next_invoice_number = v_next + 1, updated_at = now()
    WHERE company_id = p_company_id;
  END IF;

  UPDATE public.invoices
  SET invoice_number = v_final
  WHERE id = p_invoice_id AND company_id = p_company_id;

  RETURN v_final;
END;
$function$;

COMMENT ON FUNCTION public.generate_invoice_number(uuid, uuid, text) IS
  'Allocates and persists the next number of the company''s own series (PF- series for proformas): the first value from the counter on that no invoice uses, padded to the width of the series'' highest number (three digits for an empty series). Refuses with PT409 INVOICE_NUMBER_SERIES_BEHIND, using up nothing, when the series already has a higher number. Requires the caller to be a member of the company; only a service_role or direct database connection with no auth.uid() is trusted without one. Raises 42501 otherwise. Not callable by anon.';

REVOKE EXECUTE ON FUNCTION public.generate_invoice_number(uuid, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.generate_invoice_number(uuid, uuid, text)
  TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 3. Preview and the settings check
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.invoice_number_series_status(
  p_company_id uuid,
  p_document_type text DEFAULT 'invoice',
  p_prefix text DEFAULT NULL,
  p_next_number integer DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_proforma boolean := COALESCE(p_document_type = 'proforma', false);
  v_prefix text;
  v_counter integer;
  v_next bigint;
  v_highest bigint;
  v_width integer;
  v_behind boolean;
  v_trusted boolean;
BEGIN
  -- Same fail-closed rule as generate_invoice_number; see the comment there.
  v_trusted := auth.uid() IS NULL
    AND (
      COALESCE(auth.role(), '') = 'service_role'
      OR (auth.role() IS NULL AND session_user <> 'authenticator')
    );

  IF NOT v_trusted AND NOT EXISTS (
    SELECT 1 FROM public.company_members
    WHERE user_id = auth.uid() AND company_id = p_company_id
  ) THEN
    RAISE EXCEPTION 'unauthorized: caller is not a member of company %', p_company_id
      USING ERRCODE = '42501';
  END IF;

  SELECT
    CASE WHEN v_proforma THEN 'PF-' ELSE COALESCE(cs.invoice_prefix, '') END,
    CASE WHEN v_proforma THEN cs.next_proforma_number ELSE cs.next_invoice_number END
  INTO v_prefix, v_counter
  FROM public.company_settings cs
  WHERE cs.company_id = p_company_id;

  IF NOT FOUND OR v_counter IS NULL THEN
    RETURN NULL;
  END IF;

  -- A proposed prefix or next number (the settings check) is judged in place
  -- of the stored one.
  IF p_prefix IS NOT NULL AND NOT v_proforma THEN
    v_prefix := p_prefix;
  END IF;
  IF p_next_number IS NOT NULL THEN
    v_counter := p_next_number;
  END IF;

  SELECT pos.next_value, pos.highest_value, pos.width INTO v_next, v_highest, v_width
  FROM public.invoice_number_series_position(p_company_id, v_prefix, v_counter, v_proforma) pos;

  v_behind := v_highest IS NOT NULL AND v_highest > v_next;

  RETURN jsonb_build_object(
    'prefix', v_prefix,
    'next_invoice_number', v_counter,
    'next_number', CASE
      WHEN v_behind THEN NULL
      ELSE v_prefix || LPAD(v_next::text, GREATEST(v_width, length(v_next::text)), '0')
    END,
    'highest_number', v_highest,
    'behind', v_behind,
    'first_allowed', COALESCE(v_highest + 1, 1),
    'width', v_width
  );
END;
$function$;

COMMENT ON FUNCTION public.invoice_number_series_status(uuid, text, text, integer) IS
  'Where the company''s own invoice series (PF- series for proformas) stands, without writing: next_number is what generate_invoice_number would issue, or null when behind is true (a higher number already exists, first_allowed is the lowest next number that continues the series); width is the digits the series writes a number with (the highest number''s, 3 when it has none). p_prefix and p_next_number judge a proposed setting instead of the stored one. Requires the caller to be a member of the company; only a service_role or direct database connection with no auth.uid() is trusted without one. Raises 42501 otherwise. Not callable by anon.';

REVOKE EXECUTE ON FUNCTION public.invoice_number_series_status(uuid, text, text, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.invoice_number_series_status(uuid, text, text, integer)
  TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
