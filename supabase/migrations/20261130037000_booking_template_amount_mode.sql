-- =============================================================================
-- booking_template_library.amount_mode
-- =============================================================================
--
-- How a booking template's amounts are given when it is used:
--   ratio     one total is typed and split by the lines' shares and VAT rates
--             (applyTemplate in lib/bookkeeping/template-library.ts). The
--             default, and what every existing template keeps.
--   per_line  each line gets an amount field of its own and there is no total;
--             lines left empty are not booked, and the verifikat is booked
--             only once debit and credit agree. A daily cash register report
--             (dagskassa) is the shape: fixed rows, different figures daily.
--
-- The amounts themselves are never stored on the template in either mode; a
-- per-line template's lines carry accounts, sides and texts only.
--
-- A NOT NULL column with a constant default is a catalogue-only change, and
-- the CHECK reads a small table, so both land in one migration.

ALTER TABLE public.booking_template_library
  ADD COLUMN IF NOT EXISTS amount_mode TEXT NOT NULL DEFAULT 'ratio';

ALTER TABLE public.booking_template_library
  DROP CONSTRAINT IF EXISTS btl_amount_mode_check;
ALTER TABLE public.booking_template_library
  ADD CONSTRAINT btl_amount_mode_check
  CHECK (amount_mode IN ('ratio', 'per_line'));

COMMENT ON COLUMN public.booking_template_library.amount_mode IS
  'ratio: one total split by the lines'' shares (default). per_line: an amount '
  'typed on each line when the template is used, no total.';

NOTIFY pgrst, 'reload schema';
