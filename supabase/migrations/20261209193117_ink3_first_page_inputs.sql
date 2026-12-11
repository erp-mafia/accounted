-- =============================================================================
-- ink3_underlag_inputs.first_page: what an ideell förening enters for the
-- first page of Inkomstdeklaration 3
--
-- The first page (INK3M) has no SRU field codes, so its rutor cannot live in
-- field_overrides (four-digit codes). first_page holds them by ruta:
--
--   * 1.3 and 1.4, the underlag för särskild löneskatt på pensionskostnader:
--     the underlag reads them from the pension accounts, and the user's own
--     figure replaces that ("Underlaget kan du få från
--     tjänstepensionsförsäkringsbolaget", Skatteverket).
--   * 1.7 to 1.14, the underlag för fastighetsavgift and fastighetsskatt.
--   * 1.15, the underlag för skattereduktion: gåva (2026P4), or förnybar el in
--     kilowattimmar (2025P4).
--
-- 1.1 and 1.2 are not stored: they are INK3S 7.9 and 7.10.
-- Whole numbers, not negative ({"1.3": 48000, "1.7": 9287}).
-- =============================================================================

CREATE OR REPLACE FUNCTION public.ink3_first_page_valid(p_first_page jsonb)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog
AS $$
  SELECT CASE
    WHEN jsonb_typeof(p_first_page) IS DISTINCT FROM 'object' THEN false
    ELSE NOT EXISTS (
      SELECT 1
        FROM jsonb_each(p_first_page) AS e
       WHERE e.key NOT IN ('1.3', '1.4', '1.7', '1.8', '1.9', '1.10', '1.11', '1.12', '1.13', '1.14', '1.15')
          OR jsonb_typeof(e.value) IS DISTINCT FROM 'number'
          OR (e.value::text)::numeric <> trunc((e.value::text)::numeric)
          OR (e.value::text)::numeric < 0
          OR (e.value::text)::numeric > 999999999999
    )
  END
$$;

COMMENT ON FUNCTION public.ink3_first_page_valid(jsonb) IS
  'CHECK helper for ink3_underlag_inputs.first_page: an object of INK3 first-page rutor (1.3, 1.4, 1.7 to 1.15) to whole numbers that are not negative.';

ALTER TABLE public.ink3_underlag_inputs
  ADD COLUMN first_page jsonb NOT NULL DEFAULT '{}'::jsonb
    CONSTRAINT ink3_underlag_inputs_first_page_check
    CHECK (public.ink3_first_page_valid(first_page));

COMMENT ON COLUMN public.ink3_underlag_inputs.first_page IS
  'The user''s figures for the first page of INK3 by ruta: 1.3/1.4 särskild löneskatt (replaces the figure from the books), 1.7-1.14 fastighetsavgift and fastighetsskatt, 1.15 skattereduktion.';

NOTIFY pgrst, 'reload schema';
