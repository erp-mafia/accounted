-- K3 årsredovisning: the comparison year's movements in equity that an SIE
-- balance file cannot show, as the user states them
-- (src/lib/bokslut/arsredovisning/balance-file-equity.ts).
--
-- A comparison year that came in as an SIE balance file (#IB, #UB, #RES, no
-- #VER) has no verifikat in the books. The specification of changes in
-- equity (ÅRL 6 kap. 2 § andra stycket, K3 6.3) reads the year's result and
-- the disposition of last year's result from the file; a dividend, a
-- tillskott or a share issue the file does not show, and the user states it
-- on the year's own narrative (the report that prints the comparison year).
--
-- arsredovisning_narratives.previous_year_equity_movements: per equity post
-- (the concept, for example BalanseratResultat) the stated rows (the kind of
-- movement) and their amounts in whole kronor, an increase of the post
-- positive:
--   { "BalanseratResultat": { "utdelning": -150000, "aktieagartillskott": 50000 },
--     "Aktiekapital": { "nyemission": 25000 } }
-- '{}' is "nothing stated": what the file does not show stays Övriga
-- förändringar, as before. The app validates posts, kinds and amounts, and
-- that each post's rows sum to what the file does not show
-- (workflow-schemas.ts, workflow-service.ts); the CHECK bounds the shape and
-- the size, as for fixed_asset_note_rows.
--
-- A new column on an existing table: its company-scoped RLS policies already
-- cover it; no policy, trigger or RPC changes.
-- pg-test: skip (a column with a CHECK constraint only; no trigger, RPC or RLS change)

ALTER TABLE public.arsredovisning_narratives
  ADD COLUMN previous_year_equity_movements JSONB NOT NULL DEFAULT '{}'::jsonb
    CHECK (
      jsonb_typeof(previous_year_equity_movements) = 'object'
      AND octet_length(previous_year_equity_movements::text) <= 64000
    );

COMMENT ON COLUMN public.arsredovisning_narratives.previous_year_equity_movements IS
  'K3: the comparison year''s movements in equity an SIE balance file cannot show, per equity post and kind of movement, in kronor (lib/bokslut/arsredovisning/balance-file-equity.ts).';

NOTIFY pgrst, 'reload schema';
