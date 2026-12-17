-- The inflow sorter's decision on an inbox item, the supplier invoice it
-- concerns, and a task's Klar.
--
-- The sorter (src/lib/intake/sorter.ts sortReading) decides where a read
-- document belongs; src/lib/operations/inbox-sort.ts writes that decision
-- here as the reading lands, for a company switched on under inflow_sorter
-- (20261217160000). Nothing else of the item changes: what was filed, its
-- reading, its bank proposal and its arrival stay as they were.
--
--   sorted_as                     the destination: inkommande, link_invoice,
--                                 task, bank_pair or dokument
--   sort_reason                   a code from the sorter's closed list
--                                 (SORT_REASONS), never sender text
--   sort_confidence               exact, strong or likely (the evidence words
--                                 a person is shown, never a score)
--   sorted_at                     when the decision was written
--   concerns_supplier_invoice_id  the supplier invoice an exact reminder, copy
--                                 or credit note is linked to; SET NULL when
--                                 that invoice is deleted
--   handled_at, handled_by        a task marked Klar in Att göra, and by whom
--
-- The four decision columns are written together or not at all, a link only
-- with link_invoice, and a Klar only on a task. Every audit record of a
-- decision goes to processing_history as DocumentSorted (registered below),
-- with codes and the rules version only.
--
-- invoice_inbox_items is read on every Inkorg and Att göra load: the columns
-- are nullable with no default (a catalogue change only), the CHECKs and the
-- foreign keys are added NOT VALID (binding every new and changed row, reading
-- none) and validated in 20261217160200, a migration of its own, so this
-- file's lock is held only for the catalogue change. Nothing is backfilled.
--
-- Columns of an existing table need no grant. pg-test:
-- tests/pg/inbox-items-sorted-place.pg.test.ts.

SELECT set_config('lock_timeout', '5s', true);

ALTER TABLE public.invoice_inbox_items
  ADD COLUMN sorted_as text,
  ADD COLUMN sort_reason text,
  ADD COLUMN sort_confidence text,
  ADD COLUMN sorted_at timestamptz,
  ADD COLUMN concerns_supplier_invoice_id uuid,
  ADD COLUMN handled_at timestamptz,
  ADD COLUMN handled_by uuid,
  ADD CONSTRAINT invoice_inbox_items_sorted_as_check CHECK (
    sorted_as IN ('inkommande', 'link_invoice', 'task', 'bank_pair', 'dokument')
  ) NOT VALID,
  ADD CONSTRAINT invoice_inbox_items_sort_confidence_check CHECK (
    sort_confidence IN ('exact', 'strong', 'likely')
  ) NOT VALID,
  -- A code, never text: lower case letters and underscores, as SORT_REASONS spells them.
  ADD CONSTRAINT invoice_inbox_items_sort_reason_check CHECK (
    sort_reason ~ '^[a-z][a-z_]{0,47}$'
  ) NOT VALID,
  ADD CONSTRAINT invoice_inbox_items_sort_decision_whole_check CHECK (
    (sorted_as IS NULL) = (sort_reason IS NULL)
    AND (sorted_as IS NULL) = (sort_confidence IS NULL)
    AND (sorted_as IS NULL) = (sorted_at IS NULL)
  ) NOT VALID,
  ADD CONSTRAINT invoice_inbox_items_concerns_link_check CHECK (
    concerns_supplier_invoice_id IS NULL OR sorted_as = 'link_invoice'
  ) NOT VALID,
  ADD CONSTRAINT invoice_inbox_items_handled_check CHECK (
    (handled_by IS NULL OR handled_at IS NOT NULL)
    AND (handled_at IS NULL OR sorted_as = 'task')
  ) NOT VALID,
  ADD CONSTRAINT invoice_inbox_items_concerns_supplier_invoice_id_fkey
    FOREIGN KEY (concerns_supplier_invoice_id) REFERENCES public.supplier_invoices(id) ON DELETE SET NULL NOT VALID,
  ADD CONSTRAINT invoice_inbox_items_handled_by_fkey
    FOREIGN KEY (handled_by) REFERENCES auth.users(id) ON DELETE SET NULL NOT VALID;

COMMENT ON COLUMN public.invoice_inbox_items.sorted_as IS
  'The inflow sorter''s destination for the item: inkommande, link_invoice, task, bank_pair or dokument. NULL when it never sorted it.';
COMMENT ON COLUMN public.invoice_inbox_items.sort_reason IS
  'Why the sorter put it there: a code from its closed list (src/lib/intake/sorter.ts SORT_REASONS), never text.';
COMMENT ON COLUMN public.invoice_inbox_items.sort_confidence IS
  'How sure the sorter was: exact, strong or likely. Never a score.';
COMMENT ON COLUMN public.invoice_inbox_items.sorted_at IS
  'When the sorter''s decision was written.';
COMMENT ON COLUMN public.invoice_inbox_items.concerns_supplier_invoice_id IS
  'The supplier invoice an exact reminder, copy or credit note is linked to. Books nothing; Ångra in Gjort clears it.';
COMMENT ON COLUMN public.invoice_inbox_items.handled_at IS
  'When a task (sorted_as = task) was marked Klar in Att göra.';
COMMENT ON COLUMN public.invoice_inbox_items.handled_by IS
  'Who marked the task Klar.';

-- The foreign key's probe when a supplier invoice is deleted, and the read of
-- the items linked to one, look rows up by this column.
CREATE INDEX idx_invoice_inbox_items_concerns_supplier_invoice
  ON public.invoice_inbox_items (concerns_supplier_invoice_id)
  WHERE concerns_supplier_invoice_id IS NOT NULL;

-- processing_history.event_type has an FK to processing_event_types, and the
-- append is best-effort, so an unregistered type would lose the record
-- silently (see 20260901110000). DocumentSorted carries the item and document
-- ids, the destination, the reason code, the confidence, the target id and
-- the rules version: never text.
INSERT INTO public.processing_event_types (event_type) VALUES
  ('DocumentSorted')
ON CONFLICT (event_type) DO NOTHING;

NOTIFY pgrst, 'reload schema';
