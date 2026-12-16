SELECT set_config('lock_timeout', '3s', true);

-- The reverse-charge box a learned counterpart was last booked in.
--
-- A counterpart learned as one pair kept only vat_treatment 'reverse_charge'
-- and replayed it as an EU service (ruta 21, basis 4535). A purchase in
-- another box, such as a service from outside the EU (ruta 22, basis 4531),
-- therefore taught nothing, and the next invoice of the same seller started
-- over. The pair now keeps the box the booking used and proposes it again,
-- always into a review (src/lib/bookkeeping/learned-reverse-charge-box.ts).
--
--   eu_goods          basis 4515, ruta 20
--   eu_services       basis 4535, ruta 21
--   non_eu_services   basis 4531, ruta 22
--   NULL              books as an EU service, what every existing row does
--
-- The three boxes a bank booking can name (REVERSE_CHARGE_TREATMENT_KINDS in
-- src/lib/bookkeeping/vat-entries.ts). A line_pattern carries its box as its
-- own basis account and leaves this NULL. Nothing is backfilled: the next
-- booking teaches it.
--
-- The CHECK names the values only, never vat_treatment beside them: code from
-- before this column corrects a pair to other moms without touching it, and
-- that write must pass. The readers take the box only from a single pair
-- whose vat_treatment is reverse_charge.
--
-- categorization_templates_bump_version() and the audit trigger compare whole
-- rows less a list of state columns, so a changed box is a new version of the
-- rule and is logged, with no change to either.
--
-- Locks: ADD COLUMN without a default and a NOT VALID constraint are
-- catalogue changes; the constraint is validated in 20261216161010, in a
-- transaction of its own, so this file never scans the table under the
-- ALTER's lock.
--
-- Grants: the table keeps its table-level privileges, so the column is read
-- and written like the rest of the row under its RLS policies.
--
-- pg-test: tests/pg/categorization-templates-reverse-charge-kind.pg.test.ts

ALTER TABLE public.categorization_templates
  ADD COLUMN reverse_charge_kind text,
  ADD CONSTRAINT categorization_templates_reverse_charge_kind_check CHECK (
    reverse_charge_kind IN ('eu_goods', 'eu_services', 'non_eu_services')
  ) NOT VALID;

COMMENT ON COLUMN public.categorization_templates.reverse_charge_kind IS
  'The box a single reverse-charge pair was last booked in: eu_goods (ruta 20), eu_services (ruta 21) or non_eu_services (ruta 22). NULL books as an EU service. Read only when vat_treatment is reverse_charge and there is no line_pattern.';

NOTIFY pgrst, 'reload schema';
