-- A skattekonto row records why it is linked to its verifikat, and that a
-- link was removed from it.
-- pg-test: tests/pg/skattekonto-link-basis.pg.test.ts
--
-- Why
--
-- The skattekonto sync links a row to the verifikat that already books it
-- when the two match one to one, exact to the ore and at most a few days
-- apart (src/extensions/general/skatteverket/lib/skattekonto-exact-links.ts).
-- Until now a person clicked every link, so the row needed to say neither who
-- paired it nor that a pair had been taken apart. Both matter now:
--
--   link_basis,       why the row is linked: the shared vocabulary of
--   link_evidence     src/lib/links/link-basis.ts (a unit test keeps the
--                     lists equal), as on the six link tables of
--                     20261016160000. 'rule_amount_date' is the sync's own
--                     link, and the audit trigger of 20261101003500 stores
--                     the whole row, so behandlingshistoriken can tell it
--                     from a person's even when that person started the sync.
--                     Rows linked before this stay NULL: not recorded, never
--                     guessed.
--   link_removed_at   when a link was last taken off the row. The sync never
--                     links such a row by itself again: a person who removes
--                     a link would otherwise get it back at the next sync. The
--                     row still gets its proposal, and a person can still
--                     link it.
--
-- A link is taken off in many places: Koppla bort, a storno of the verifikat
-- the row was booked as (reverseEntry), an edited draft that releases its
-- rows. One BEFORE UPDATE trigger sees them all, so no path has to remember
-- it. Two cases are no removal, because nobody judged the pair wrong and the
-- row may match the verifikat that replaces the old one:
--
--   the verifikat is gone    a deleted draft, delete_last_voucher, a reset
--                            räkenskapsår (the foreign key's ON DELETE SET
--                            NULL, or the same write by hand);
--   the sync lets go of      its verifikat was reversed (releaseRuleLinks,
--   its own link             after a storno or an undone SIE import). That
--                            writer clears the basis in the same write, which
--                            nothing else does.
--
-- The trigger also clears the basis, which describes the current link only. A
-- link that moves from a verifikat to its correction and back keeps its basis:
-- the link follows the verifikat it was recorded for, as on transactions
-- (20261016160100).
--
-- Additive: the code production serves until the next deploy reads and writes
-- none of the columns, and the trigger only sets them.
--
-- Links taken off before the columns existed are noted by the next migration,
-- 20261217091138.

SELECT set_config('lock_timeout', '5s', true);

ALTER TABLE public.skattekonto_transactions
  ADD COLUMN link_basis text,
  ADD COLUMN link_evidence jsonb,
  ADD COLUMN link_removed_at timestamptz,
  ADD CONSTRAINT skattekonto_transactions_link_basis_check CHECK (link_basis IN (
    'user_confirmed', 'user_created', 'rule_ocr_reference', 'rule_amount_date',
    'rule_counterparty', 'agent_proposed_user_approved',
    'agent_autonomous_within_grant', 'client_asserted', 'import_carried_over',
    'system_derived'
  )),
  ADD CONSTRAINT skattekonto_transactions_link_evidence_check CHECK (
    link_evidence IS NULL
    OR (jsonb_typeof(link_evidence) = 'object' AND octet_length(link_evidence::text) <= 2000)
  );

COMMENT ON COLUMN public.skattekonto_transactions.link_basis IS
  'Why the row is linked to its verifikat (journal_entry_id): src/lib/links/link-basis.ts. rule_amount_date is the sync''s own link (skattekonto-exact-links.ts). NULL when not recorded (linked before 2026-12-17). Cleared when the link is removed.';
COMMENT ON COLUMN public.skattekonto_transactions.link_evidence IS
  'What the writer of the verifikat link saw: rule_id, pending_operation_id. NULL when not recorded.';
COMMENT ON COLUMN public.skattekonto_transactions.link_removed_at IS
  'When a verifikat link was last taken off the row (trigger skattekonto_transactions_link_ends). Not set when the verifikat was deleted, nor when the sync let go of its own link to a reversed one. The sync never links a row with this set by itself; a person still can.';
COMMENT ON COLUMN public.skattekonto_transactions.suggested_journal_entry_id IS
  'Best verifikat proposed for an open row by the Skatteverket sync: a proposal, never a link (journal_entry_id is the link). An exact one-to-one match is linked by the sync itself instead of proposed (src/extensions/general/skatteverket/lib/skattekonto-exact-links.ts); everything else waits here for a person.';

CREATE OR REPLACE FUNCTION public.skattekonto_transactions_link_ends()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO ''
AS $$
BEGIN
  IF NEW.link_basis IS NOT DISTINCT FROM OLD.link_basis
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
  'Notes on a skattekonto row that its verifikat link was taken off, unless the verifikat is gone or the writer cleared the basis with the link (the sync letting go of its own), and clears the basis (20261217091137).';

REVOKE ALL ON FUNCTION public.skattekonto_transactions_link_ends() FROM PUBLIC, anon;

CREATE TRIGGER skattekonto_transactions_link_ends
  BEFORE UPDATE ON public.skattekonto_transactions
  FOR EACH ROW
  WHEN (OLD.journal_entry_id IS NOT NULL AND NEW.journal_entry_id IS NULL)
  EXECUTE FUNCTION public.skattekonto_transactions_link_ends();

NOTIFY pgrst, 'reload schema';
