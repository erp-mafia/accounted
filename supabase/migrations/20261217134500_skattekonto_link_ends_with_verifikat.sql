-- A skattekonto row lets go of a reversed verifikat without being marked as
-- unlinked by someone, whoever made the link.
-- pg-test: tests/pg/skattekonto-link-basis.pg.test.ts
--
-- link_removed_at (20261217091137) marks a row whose link was taken off, and
-- the sync never links such a row by itself again. The sync's own release of a
-- link to a reversed verifikat is no removal, and the trigger told it apart by
-- the basis it cleared in the same write. That says nothing for a link made
-- before the basis was recorded: it has none to clear, so the release read as
-- a person's and the row was marked for good. The sync now lets go of every
-- link to a reversed verifikat (releaseLinksToReversed,
-- src/lib/skatteverket/skattekonto-link.ts), and most of those are that old.
-- A storno that releases the row it was booked from (reverseEntry) cleared
-- only the pointer, and read as a removal too.
--
-- Both therefore write evidence along with the cleared pointer, which nothing
-- else does when a link ends. The trigger takes either as the sign and
-- stores neither, as before. Everything else is the function of 20261217091137
-- unchanged: a link that is taken off is marked, one whose verifikat was
-- deleted is not.

CREATE OR REPLACE FUNCTION public.skattekonto_transactions_link_ends()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO ''
AS $$
BEGIN
  IF NEW.link_basis IS NOT DISTINCT FROM OLD.link_basis
     AND NEW.link_evidence IS NOT DISTINCT FROM OLD.link_evidence
     AND EXISTS (SELECT 1 FROM public.journal_entries e WHERE e.id = OLD.journal_entry_id)
  THEN
    NEW.link_removed_at := pg_catalog.now();
  END IF;
  NEW.link_basis := NULL;
  NEW.link_evidence := NULL;
  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.skattekonto_transactions_link_ends() IS
  'Notes on a skattekonto row that its verifikat link was taken off, unless the verifikat is gone or the writer changed the basis or the evidence along with the link (the link ended with a reversed verifikat), and clears both (20261217091137, 20261217134500).';
COMMENT ON COLUMN public.skattekonto_transactions.link_removed_at IS
  'When a verifikat link was last taken off the row (trigger skattekonto_transactions_link_ends). Not set when the link ended with its verifikat: deleted, or reversed and let go of by the app. The sync never links a row with this set by itself; a person still can.';
