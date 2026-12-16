SELECT set_config('lock_timeout', '5s', true);

-- A skattekonto row on Kronofogden's side only.
--
-- Skatteverket's transaktioner answer carries rows that move only
-- Kronofogden's part of the skattekonto ("Inbetalt till KFM", kostnadsränta
-- charged at Kronofogden): beloppKronofogden set, beloppSkatteverket absent.
-- The sync skipped them as incomplete, because belopp_skatteverket is NOT
-- NULL, and kept their raw rows in an extension_data trace nothing reads. They
-- are complete events: saldoKronofogden in the same answer is the sum of the
-- rows' belopp_kronofogden only with them counted.
--
-- They are stored with a status of their own, 'kronofogden', with
-- belopp_skatteverket 0 and belopp_kronofogden as given
-- (src/lib/skatteverket/skattekonto-open-rows.ts: KRONOFOGDEN_ROW_STATUS).
-- A status of their own, not 'booked' with 0 kr, because every reader of
-- Skatteverket's side already reads status 'booked' or 'upcoming': the work
-- lists, counts, bookings, proposals, AGI settlement and the reconciliation
-- leave the rows out without a filter each, and so does any reader written
-- later. A 0 kr 'booked' row would be an open event in all of them.
--
-- How such an event is booked waits on an account decision. Until then the
-- second constraint keeps the row out of every link, proposal and ignore,
-- whatever path writes: no verifikat pointer, no suggested verifikat, never
-- ignored, 0 kr at Skatteverket and an amount at Kronofogden.
--
-- A carried-out row never turns back into a forecast. The sync drops a
-- kommande row whose key the table holds as a booked or a Kronofogden-only
-- row (skattekonto-sync.ts, safeRows), but it reads the table before it
-- writes: a sync still holding an older answer, in which the event was
-- kommande, could write that forecast over the row an overlapping sync had
-- just stored as carried out. The trigger decides at the moment of the write:
-- an update that would set 'upcoming' on a 'booked' or 'kronofogden' row is
-- skipped (the trigger returns NULL), the stored row stays as it is, and the
-- rest of the upsert goes through. Only the sync sets 'upcoming' on a stored
-- row.
--
-- Additive: the code served before this lands writes only 'booked' and
-- 'upcoming', no row holds 'kronofogden' yet, and it drops a forecast whose
-- key a booked row holds (the same safeRows rule), so both checks pass every
-- row and the trigger only closes the window between that read and the write.
--
-- LOCKS: the constraints scan the table and CREATE TRIGGER holds it against
-- writes for a moment; lock_timeout keeps either from queueing behind a long
-- transaction.
--
-- Undo: DELETE the 'kronofogden' rows (they return to the sync's skipped-row
-- trace on the next sync), drop the trigger
-- keep_carried_out_skattekonto_transactions and its function, drop
-- skattekonto_transactions_kronofogden_row_inert and re-add
-- skattekonto_transactions_status_check with ('booked', 'upcoming').
--
-- pg-test: tests/pg/skattekonto-kronofogden-rows.pg.test.ts

ALTER TABLE public.skattekonto_transactions
  DROP CONSTRAINT IF EXISTS skattekonto_transactions_status_check;

ALTER TABLE public.skattekonto_transactions
  ADD CONSTRAINT skattekonto_transactions_status_check
  CHECK (status IN ('booked', 'upcoming', 'kronofogden'));

ALTER TABLE public.skattekonto_transactions
  ADD CONSTRAINT skattekonto_transactions_kronofogden_row_inert
  CHECK (
    status <> 'kronofogden'
    OR (
      belopp_skatteverket = 0
      AND belopp_kronofogden IS NOT NULL
      AND belopp_kronofogden <> 0
      AND journal_entry_id IS NULL
      AND suggested_journal_entry_id IS NULL
      AND is_ignored = false
    )
  );

COMMENT ON CONSTRAINT skattekonto_transactions_kronofogden_row_inert ON public.skattekonto_transactions IS
  'A Kronofogden-only row (status kronofogden) is no Skatteverket event: 0 kr at Skatteverket, an amount at Kronofogden, never linked, proposed or ignored (skattekonto-open-rows.ts: KRONOFOGDEN_ROW_STATUS).';

CREATE OR REPLACE FUNCTION public.skattekonto_transactions_keep_carried_out()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO ''
AS $$
BEGIN
  IF NEW.status = 'upcoming' AND OLD.status IN ('booked', 'kronofogden') THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.skattekonto_transactions_keep_carried_out() FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON FUNCTION public.skattekonto_transactions_keep_carried_out() IS
  'Skips an update that would turn a carried-out skattekonto row (booked, or kronofogden) back into a forecast (upcoming): an older kommande answer never replaces what was carried out.';

DROP TRIGGER IF EXISTS keep_carried_out_skattekonto_transactions ON public.skattekonto_transactions;
CREATE TRIGGER keep_carried_out_skattekonto_transactions
  BEFORE UPDATE ON public.skattekonto_transactions
  FOR EACH ROW
  EXECUTE FUNCTION public.skattekonto_transactions_keep_carried_out();

NOTIFY pgrst, 'reload schema';
