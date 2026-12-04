-- A staged proposal's title in the approver's language.
--
-- pending_operations.title stays the Swedish text every door writes and
-- agents, the API and the audit read. title_i18n is the same title as a
-- message: the key under pending.titles in src/messages/{sv,en}.json and the
-- values in order ({"key": "create_customer", "values": ["Acme AB"]}), so
-- the approval queue says it in the viewer's language
-- (src/lib/pending-operations/staged-title.ts). NULL on a row staged before
-- this column, or by a path that writes no message: the queue then shows the
-- stored title.
--
-- RLS: the table's row policies already cover the new column. Grants: the
-- table-level privileges cover it (no column-level grants on this table).

-- Staging writes this table on every proposal: fail the migration job
-- instead of queueing writes behind a long lock.
SELECT set_config('lock_timeout', '5s', true);

ALTER TABLE public.pending_operations
  ADD COLUMN IF NOT EXISTS title_i18n jsonb;

COMMENT ON COLUMN public.pending_operations.title_i18n IS
  'The title as a message for the approval queue: {key, values} under pending.titles in the app''s catalogues; null when the stored Swedish title is shown as it is.';

NOTIFY pgrst, 'reload schema';
