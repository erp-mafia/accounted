-- Notes on the open skattekonto rows whose verifikat link was taken off before
-- link_removed_at existed (20261217091137), so the first sync that links by
-- itself does not put back a link a person has removed.
--
-- From the audit rows the trigger of 20261101003500 wrote, whatever ended the
-- link. One removed before 2026-11-01 left no trace and is not noted.
--
-- A file of its own, because the scan of audit_log takes about eight seconds in
-- production: in 20261217091137 the ALTER would lock the table for that long.
-- The trigger of that file is in place by now, so a link taken off while this
-- runs is noted by it, and that note is not overwritten here.

UPDATE public.skattekonto_transactions t
   SET link_removed_at = removed.at
  FROM (
    SELECT a.record_id, max(a.created_at) AS at
      FROM public.audit_log a
     WHERE a.table_name = 'skattekonto_transactions'
       AND a.old_state ->> 'journal_entry_id' IS NOT NULL
       AND a.new_state ->> 'journal_entry_id' IS NULL
     GROUP BY a.record_id
  ) removed
 WHERE t.id = removed.record_id
   AND t.journal_entry_id IS NULL
   AND t.link_removed_at IS NULL;
