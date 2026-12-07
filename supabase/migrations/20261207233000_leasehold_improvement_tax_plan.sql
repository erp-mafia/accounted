-- The tax plan of a förbättringsutgift på annans fastighet (IL 19 kap.
-- 26 §), beside the building's and the markanläggning's.
--
-- Why this exists: a tenant deducts the cost of a ny-, till- or ombyggnad
-- or a similar improvement of a property it holds with nyttjanderätt
-- through yearly värdeminskningsavdrag on a plan of at most five percent a
-- year, ten for täckdiken (IL 19 kap. 26 § första stycket). The book plan
-- (7840, often over the lease) is not that deduction, yet the register
-- refused a tax plan on the category, so INK2S 4.9 deducted the book
-- depreciation as if it were.
--
-- What this migration changes: assets_tax_depreciation_check also takes a
-- rate on 'leasehold_improvement', at most 10 percent. The primäravdrag
-- stays a building's (IL 19 kap. 5 a §). Every other part of the check is
-- as in 20261031200901_building_tax_depreciation.sql;
-- set_asset_tax_plan_applies_from is unchanged and reaches the new
-- category as it reaches the others.
--
-- pg-test: tests/pg/leasehold-improvement-tax-plan.pg.test.ts

-- assets is read at every year-end and on every register page: fail the
-- migration job instead of queueing them behind a long transaction.
SELECT set_config('lock_timeout', '5s', true);

ALTER TABLE public.assets DROP CONSTRAINT assets_tax_depreciation_check;
ALTER TABLE public.assets
  ADD CONSTRAINT assets_tax_depreciation_check CHECK (
    (tax_depreciation_rate IS NULL OR (tax_depreciation_rate > 0 AND tax_depreciation_rate <= 100))
    AND (tax_depreciation_rate IS NULL OR category IN ('building', 'land_improvement', 'leasehold_improvement'))
    AND (category NOT IN ('land_improvement', 'leasehold_improvement') OR tax_depreciation_rate IS NULL OR tax_depreciation_rate <= 10)
    AND (NOT tax_primary_allowance OR category = 'building')
    AND (tax_depreciation_from IS NULL OR tax_depreciation_from >= acquisition_date)
    AND ((tax_depreciation_rate IS NULL) = (tax_plan_applies_from IS NULL))
  );

COMMENT ON COLUMN public.assets.tax_depreciation_rate IS
  'IL 19 kap. 5 § / 19 kap. 26 § / 20 kap. 5 §: tax depreciation in percent a year of the acquisition value (building, förbättringsutgift på annans fastighet or markanläggning); NULL: no tax plan stated.';

NOTIFY pgrst, 'reload schema';
