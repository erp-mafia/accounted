-- =============================================================================
-- ink2_declaration_inputs.confirmed_against: the bookings a figure was
-- confirmed for
--
-- INK2S 4.7 e and f are confirmed for the share sales that are taxed. With
-- only the amount in field_values, it stood after another sale was taxed, or
-- one was reversed or corrected, and the return filed it beside the 4.7 a and
-- b of other sales. With a fingerprint stored beside it (which sales were
-- taxed, what each booked, and the förlust earlier years left), the app sees
-- that the amount was confirmed for other sales and asks for it again
-- (lib/reports/ink2/share-sales.ts, taxedSalesBasis).
--
-- Field code to a text the app writes and compares. A code in field_values
-- that is missing here was saved without it.
--
-- The column rides on the table's RLS, writer-role, stay-put, audit and
-- updated_at triggers (20261210014800).
-- =============================================================================

ALTER TABLE public.ink2_declaration_inputs
  ADD COLUMN confirmed_against jsonb NOT NULL DEFAULT '{}'::jsonb
    CONSTRAINT ink2_declaration_inputs_confirmed_against_check
    CHECK (jsonb_typeof(confirmed_against) = 'object');

COMMENT ON COLUMN public.ink2_declaration_inputs.confirmed_against IS
  'Per field code in field_values that the company confirmed for certain bookings: those bookings, as a text the app compares. INK2S 4.7 e and f are asked again once the taxed share sales are others.';

NOTIFY pgrst, 'reload schema';
