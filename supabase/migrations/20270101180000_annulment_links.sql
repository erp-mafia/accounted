-- An earlier system's annulment is a verifikat of its own ("Annullering av
-- V307"). It arrives by import with no link to the one it annuls, and both stay
-- posted: the books are right, but the verifikat list cannot hide the pair the
-- way it hides a storno pair.
--
-- The link lives beside the verifikat, not on them: a committed entry is
-- immutable, and setting an imported original to 'reversed' would make the next
-- sync of the same year read it as missing and book it again.
--
-- pg-test: tests/pg/annulment-links.pg.test.ts

CREATE TABLE IF NOT EXISTS public.annulment_links (
  original_id uuid PRIMARY KEY REFERENCES public.journal_entries(id) ON DELETE CASCADE,
  annulment_id uuid NOT NULL UNIQUE REFERENCES public.journal_entries(id) ON DELETE CASCADE,
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS annulment_links_company_idx ON public.annulment_links (company_id);

ALTER TABLE public.annulment_links ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS annulment_links_select ON public.annulment_links;
CREATE POLICY annulment_links_select
  ON public.annulment_links FOR SELECT
  USING (company_id IN (SELECT public.user_company_ids()));

-- Written only by link_annulled_entries below.
REVOKE ALL ON TABLE public.annulment_links FROM anon, authenticated;
GRANT SELECT ON TABLE public.annulment_links TO authenticated, service_role;

-- Computed field of journal_entries: one half of a linked pair whose both
-- halves still stand. If either is reversed here later, the other shows again.
CREATE OR REPLACE FUNCTION public.annulled_pair(entry public.journal_entries)
RETURNS boolean
LANGUAGE sql STABLE
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.annulment_links l
    JOIN public.journal_entries o ON o.id = l.original_id AND o.status = 'posted'
    JOIN public.journal_entries a ON a.id = l.annulment_id AND a.status = 'posted'
    WHERE l.original_id = entry.id OR l.annulment_id = entry.id
  )
$$;

GRANT EXECUTE ON FUNCTION public.annulled_pair(public.journal_entries) TO authenticated, service_role;

-- Link every imported "Annullering av <number>" to the verifikat it names: the
-- same year, the number it had in the source system, no later date, and every
-- account's net exactly mirrored. Anything else stays unlinked. Idempotent.
CREATE OR REPLACE FUNCTION public.link_annulled_entries(p_company_id uuid)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_linked integer;
BEGIN
  WITH annulments AS (
    SELECT j.id, j.fiscal_period_id, j.entry_date,
           upper(substring(j.description FROM '(?i)^\s*annullering av ([A-ZÅÄÖ]*[0-9]+)')) AS target
    FROM journal_entries j
    WHERE j.company_id = p_company_id AND j.status = 'posted' AND j.source_type = 'import'
      AND j.description ~* '^\s*annullering av [A-ZÅÄÖ]*[0-9]+'
      AND NOT EXISTS (SELECT 1 FROM annulment_links l WHERE l.annulment_id = j.id)
  ), originals AS (
    SELECT j.id, j.fiscal_period_id, j.entry_date,
           upper(coalesce(j.source_voucher_series, j.voucher_series))
             || coalesce(j.source_voucher_number, j.voucher_number)::text AS number
    FROM journal_entries j
    WHERE j.company_id = p_company_id AND j.status = 'posted' AND j.source_type = 'import'
      -- An annulled annulment would bring the first original back: left alone.
      AND j.description !~* '^\s*annullering av '
      AND NOT EXISTS (SELECT 1 FROM annulment_links l WHERE l.original_id = j.id)
  ), candidates AS (
    SELECT a.id AS annulment_id, o.id AS original_id
    FROM annulments a
    JOIN originals o ON o.fiscal_period_id = a.fiscal_period_id
      AND o.number = a.target AND o.entry_date <= a.entry_date
  ), net AS (
    SELECT l.journal_entry_id AS id, l.account_number, sum(l.debit_amount - l.credit_amount) AS amount
    FROM journal_entry_lines l
    WHERE l.journal_entry_id IN (
      SELECT annulment_id FROM candidates UNION SELECT original_id FROM candidates)
    GROUP BY 1, 2
    HAVING sum(l.debit_amount - l.credit_amount) <> 0
  ), mirrored AS (
    SELECT c.annulment_id, c.original_id
    FROM candidates c
    -- A verifikat that nets to nothing on every account mirrors one that does.
    WHERE NOT EXISTS (
        SELECT n.account_number, n.amount FROM net n WHERE n.id = c.original_id
        EXCEPT SELECT n.account_number, -n.amount FROM net n WHERE n.id = c.annulment_id)
      AND NOT EXISTS (
        SELECT n.account_number, -n.amount FROM net n WHERE n.id = c.annulment_id
        EXCEPT SELECT n.account_number, n.amount FROM net n WHERE n.id = c.original_id)
  )
  INSERT INTO annulment_links (original_id, annulment_id, company_id)
  SELECT DISTINCT ON (m.annulment_id) m.original_id, m.annulment_id, p_company_id
  FROM mirrored m
  ORDER BY m.annulment_id, m.original_id
  ON CONFLICT DO NOTHING;

  GET DIAGNOSTICS v_linked = ROW_COUNT;
  RETURN v_linked;
END;
$$;

REVOKE ALL ON FUNCTION public.link_annulled_entries(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.link_annulled_entries(uuid) TO service_role;

-- The amount sort of the verifikat list hides the pair too. The body is
-- 20261125130100's with that one line added.
CREATE OR REPLACE FUNCTION public.list_verifikat_by_amount(
  p_company_id uuid,
  p_period_id uuid DEFAULT NULL,
  p_status text DEFAULT NULL,
  p_exclude_draft boolean DEFAULT false,
  p_date_from date DEFAULT NULL,
  p_date_to date DEFAULT NULL,
  p_series text DEFAULT NULL,
  p_search_pattern text DEFAULT NULL,
  p_search_voucher_series text DEFAULT NULL,
  p_search_voucher_number integer DEFAULT NULL,
  p_search_account text DEFAULT NULL,
  p_search_amount numeric DEFAULT NULL,
  p_search_date_from date DEFAULT NULL,
  p_search_date_to date DEFAULT NULL,
  p_hide_reversed boolean DEFAULT false,
  p_collapse_corrections boolean DEFAULT false,
  p_order text[] DEFAULT NULL,
  p_limit integer DEFAULT 50,
  p_offset integer DEFAULT 0
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_jwt_role text := coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role', '');
  -- 1,000 = the most rows one list request carries (MAX_ROWS_PER_REQUEST).
  v_limit integer := least(greatest(coalesce(p_limit, 50), 1), 1000);
  v_offset integer := greatest(coalesce(p_offset, 0), 0);
  v_token text;
  v_fragment text;
  v_terms text[] := ARRAY[]::text[];
  v_order_sql text;
  v_result jsonb;
BEGIN
  -- Membership once, for the whole statement: every read below is filtered
  -- to this company by its own column.
  IF v_jwt_role IN ('anon', 'authenticated') AND NOT public.caller_is_company_member(p_company_id) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'LIST_VERIFIKAT_BY_AMOUNT_FORBIDDEN');
  END IF;

  IF coalesce(array_length(p_order, 1), 0) > 8 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'LIST_VERIFIKAT_BY_AMOUNT_INVALID_ORDER');
  END IF;

  -- The order tokens map to constant SQL fragments: no caller text ever
  -- reaches the statement.
  FOREACH v_token IN ARRAY coalesce(p_order, ARRAY[]::text[]) LOOP
    v_fragment := CASE v_token
      WHEN 'entry_date.asc' THEN 'entry_date ASC'
      WHEN 'entry_date.desc' THEN 'entry_date DESC'
      WHEN 'voucher_series.asc' THEN 'voucher_series ASC'
      WHEN 'voucher_series.desc' THEN 'voucher_series DESC'
      WHEN 'voucher_number.asc' THEN 'voucher_number ASC'
      WHEN 'voucher_number.desc' THEN 'voucher_number DESC'
      WHEN 'description.asc' THEN 'description ASC'
      WHEN 'description.desc' THEN 'description DESC'
      WHEN 'display_amount.asc' THEN 'display_amount ASC'
      WHEN 'display_amount.desc' THEN 'display_amount DESC'
      WHEN 'id.asc' THEN 'id ASC'
      WHEN 'id.desc' THEN 'id DESC'
    END;
    IF v_fragment IS NULL THEN
      RETURN jsonb_build_object('ok', false, 'code', 'LIST_VERIFIKAT_BY_AMOUNT_INVALID_ORDER');
    END IF;
    v_terms := v_terms || v_fragment;
  END LOOP;
  -- A total order whatever the caller sent: ids are unique.
  v_order_sql := array_to_string(v_terms || 'id ASC'::text, ', ');

  -- The filters are the direct list query's (the journal-entries route), one
  -- for one, with its NULL semantics: a status that is NULL fails `<>` there
  -- as it does here.
  EXECUTE format($sql$
    WITH folded AS MATERIALIZED (
      -- The originals a posted correction replaced, when the caller folds
      -- them: the route's corrections read, over every year.
      SELECT x.correction_of_id AS id
      FROM public.journal_entries x
      WHERE $16
        AND x.company_id = $1
        AND x.source_type = 'correction'
        AND x.status = 'posted'
        AND x.correction_of_id IS NOT NULL
    ),
    matching AS MATERIALIZED (
      SELECT je.id, je.entry_date, je.voucher_series, je.voucher_number, je.description
      FROM public.journal_entries je
      WHERE je.company_id = $1
        AND ($2::uuid IS NULL OR je.fiscal_period_id = $2)
        -- An explicit status, else everything but cancelled (and drafts when
        -- excluded).
        AND ($3::text IS NULL OR je.status = $3)
        AND ($3::text IS NOT NULL OR je.status <> 'cancelled')
        AND ($3::text IS NOT NULL OR NOT $4 OR je.status <> 'draft')
        AND ($5::date IS NULL OR je.entry_date >= $5)
        AND ($6::date IS NULL OR je.entry_date <= $6)
        AND ($7::text IS NULL OR je.voucher_series = $7)
        -- The search: the text, and each other reading of the needle as an
        -- arm next to it (applyVerifikatSearch).
        AND (
          $8::text IS NULL
          OR je.description ILIKE $8
          OR ($9::text IS NOT NULL AND je.voucher_series = $9 AND je.voucher_number = $10)
          OR ($11::text IS NOT NULL AND EXISTS (
            SELECT 1 FROM public.journal_entry_lines l
            WHERE l.journal_entry_id = je.id AND l.account_number = $11
          ))
          OR ($12::numeric IS NOT NULL AND EXISTS (
            SELECT 1 FROM public.journal_entry_lines l
            WHERE l.journal_entry_id = je.id AND (l.debit_amount = $12 OR l.credit_amount = $12)
          ))
          OR ($13::date IS NOT NULL AND je.entry_date >= $13 AND je.entry_date <= $14)
        )
        -- Every makulerad pair hidden: the reversed original and the storno.
        AND (NOT $15 OR (je.status <> 'reversed' AND je.source_type <> 'storno'))
        AND (NOT $15 OR NOT public.annulled_pair(je))
        -- A corrected original and its storno folded; a storno nothing
        -- corrected stays.
        AND (NOT $16 OR (
          je.id NOT IN (SELECT f.id FROM folded f)
          AND (je.source_type <> 'storno' OR je.reverses_id IS NULL
               OR je.reverses_id NOT IN (SELECT f.id FROM folded f))
        ))
    ),
    ranked AS (
      SELECT m.id, m.entry_date, m.voucher_series, m.voucher_number, m.description, a.display_amount
      FROM matching m
      LEFT JOIN public.verifikat_display_amounts($1, ARRAY(SELECT mm.id FROM matching mm)) a
        ON a.journal_entry_id = m.id
    ),
    page AS (
      SELECT * FROM ranked
      ORDER BY %1$s
      LIMIT $17 OFFSET $18
    )
    SELECT jsonb_build_object(
      'ok', true,
      'total_count', (SELECT count(*) FROM matching),
      'ids', coalesce((SELECT jsonb_agg(id ORDER BY %1$s) FROM page), '[]'::jsonb)
    )
  $sql$, v_order_sql)
  INTO v_result
  USING
    p_company_id,
    p_period_id,
    p_status,
    coalesce(p_exclude_draft, false),
    p_date_from,
    p_date_to,
    p_series,
    p_search_pattern,
    p_search_voucher_series,
    p_search_voucher_number,
    p_search_account,
    p_search_amount,
    p_search_date_from,
    p_search_date_to,
    coalesce(p_hide_reversed, false),
    coalesce(p_collapse_corrections, false),
    v_limit,
    v_offset;

  RETURN v_result;
END;
$$;

NOTIFY pgrst, 'reload schema';
