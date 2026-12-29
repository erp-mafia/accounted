-- Årsredovisning: the years of the flerårsöversikt that are not in the books,
-- as the user states them (src/lib/bokslut/arsredovisning/
-- flerarsoversikt-years.ts).
--
-- The flerårsöversikt shows the year and the three before it (BFNAR 2016:10
-- punkt 5.5; for K3 normally four to five years, BFNAR 2012:1 kapitel 3, the
-- kommentar to ÅRL 6 kap. 1 §). Accounted reads each year from its books, so
-- a company that has kept its books here for a year or two had to import
-- older years only to fill the table. The user now states the figures those
-- years' adopted årsredovisningar printed, on the narrative of the year
-- whose report shows them.
--
-- arsredovisning_narratives.flerarsoversikt_years: an object keyed by the
-- last day of each stated year, so a save changes one year and leaves the
-- others. Amounts are whole kronor, soliditet is percent with one decimal at
-- most, and balance_sheet_total is there for a K3 report, which shows it:
--   { "2024-12-31": { "period_start": "2024-01-01", "net_revenue": 520000,
--                     "result_after_financial": 41000,
--                     "soliditet_pct": 45.3 } }
-- '{}' is "nothing stated": the table shows the years in the books, as
-- before. The app validates the years and the figures, and never lets a year
-- with figures in the books be stated (workflow-schemas.ts,
-- workflow-service.ts); the CHECK bounds the shape and the size.
--
-- A new column on an existing table: its company-scoped RLS policies already
-- cover it; no policy, trigger or RPC changes.
-- pg-test: skip (a column with a CHECK constraint only; no trigger, RPC or RLS change)

ALTER TABLE public.arsredovisning_narratives
  ADD COLUMN flerarsoversikt_years JSONB NOT NULL DEFAULT '{}'::jsonb
    CHECK (
      jsonb_typeof(flerarsoversikt_years) = 'object'
      AND octet_length(flerarsoversikt_years::text) <= 4000
    );

COMMENT ON COLUMN public.arsredovisning_narratives.flerarsoversikt_years IS
  'The years of the flerårsöversikt that are not in the books, as the user states them, by the last day of each year: its first day, whole kronor and soliditet in percent (lib/bokslut/arsredovisning/flerarsoversikt-years.ts).';

NOTIFY pgrst, 'reload schema';
