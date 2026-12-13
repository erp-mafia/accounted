-- K2 årsredovisning: the comparison year's figures as the user states them,
-- post by post, in place of the books' (src/lib/bokslut/arsredovisning/
-- comparison-figures.ts).
--
-- The comparison column holds, for every post, the amount of the same post
-- for the year before (ÅRL 3 kap. 5 §), and K2 does not restate it (BFNAR
-- 2016:10 punkt 2.12): it is what last year's adopted årsredovisning printed.
-- Accounted reads it from the books of the year before. When those books are
-- not the ones the report was made from (a year migrated from another system
-- whose ledger was changed after its report was adopted), the user states
-- the adopted figures on the year's own narrative (the report that prints
-- the comparison column).
--
-- arsredovisning_narratives.comparison_figures: per K2 post (the concept, for
-- example Nettoomsattning or KassaBankExklRedovisningsmedel) the amount in
-- whole kronor as the årsredovisning prints it, a cost negative:
--   { "Nettoomsattning": 520000, "OvrigaExternaKostnader": -90000 }
-- '{}' is "nothing stated": the column prints the books, as before. The app
-- validates posts and amounts, and refuses a K3 year, a report without a
-- comparison year and a comparison year still open (workflow-schemas.ts,
-- workflow-service.ts); the CHECK bounds the shape and the size, as for
-- previous_year_equity_movements.
--
-- A new column on an existing table: its company-scoped RLS policies already
-- cover it; no policy, trigger or RPC changes.
-- pg-test: skip (a column with a CHECK constraint only; no trigger, RPC or RLS change)

ALTER TABLE public.arsredovisning_narratives
  ADD COLUMN comparison_figures JSONB NOT NULL DEFAULT '{}'::jsonb
    CHECK (
      jsonb_typeof(comparison_figures) = 'object'
      AND octet_length(comparison_figures::text) <= 16000
    );

COMMENT ON COLUMN public.arsredovisning_narratives.comparison_figures IS
  'K2: the comparison year''s figures stated in place of the books'', per K2 post, in whole kronor as printed (lib/bokslut/arsredovisning/comparison-figures.ts).';

NOTIFY pgrst, 'reload schema';
