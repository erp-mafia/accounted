-- Förbättringsutgifter på annans fastighet in the asset register.
--
-- A tenant's improvement to rented premises sits on BAS 1120, its
-- accumulated depreciation on 1129 and its yearly depreciation on 7840
-- (Avskrivningar på förbättringsutgifter på annans fastighet). The register
-- had no category for it: registered as a building, the depreciation landed
-- on 7821 and 7840 was refused as outside the building's 7820-7829.
--
-- What this migration changes: assets_category_check also allows
-- 'leasehold_improvement'. Every other category and constraint stays as it
-- was (20261031200301_asset_impairment_land_start.sql).
--
-- pg-test: tests/pg/asset-category-leasehold-improvement.pg.test.ts

-- assets is read at every year-end and on every register page: fail the
-- migration job instead of queueing them behind a long transaction.
SELECT set_config('lock_timeout', '5s', true);

ALTER TABLE public.assets DROP CONSTRAINT assets_category_check;
ALTER TABLE public.assets
  ADD CONSTRAINT assets_category_check CHECK (category IN (
    'immaterial',
    'building',
    'land',
    'land_improvement',
    'leasehold_improvement',
    'machinery',
    'equipment',
    'vehicle',
    'computer',
    'other_tangible'
  ));

NOTIFY pgrst, 'reload schema';
