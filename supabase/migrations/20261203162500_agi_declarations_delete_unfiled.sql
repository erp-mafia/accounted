-- agi_declarations: a member who writes the company's payroll deletes its AGI
-- declaration that is only generated.
-- pg-test: tests/pg/agi-declarations-delete-unfiled.pg.test.ts
--
-- WHY
-- ---
-- A salary run sent back from review to draft, or from approved to review,
-- deletes the AGI declaration generated from its figures and never filed
-- (src/lib/salary/run-status-recall.ts): the figures are about to be
-- recalculated, and a run whose payment date then moves would leave its pay
-- declared in a month it is no longer paid in. The dashboard does this on the
-- member's own session, and the table had select, insert and update policies
-- but no delete policy, so the delete matched no row and raised nothing. Only
-- v1 and MCP, on the service role, removed the declaration.
--
-- WHAT
-- ----
-- One delete policy in the standard write model (20260702093000): the row is
-- the caller's active company's, and the caller writes there
-- (current_user_can_write(): neither viewer nor invoicer, so whoever may run
-- the company's payroll). And the row is only generated:
--   * status 'generated', no submitted_at, no kvittensnummer: never filed.
--     exported (the old manual download, whose file may have been uploaded
--     by hand), pending_signature, submitted, accepted and rejected all stay;
--   * no tax payment file, payment or payment voucher on it: a declaration
--     the tax was paid from keeps the record of that payment;
--   * no Skatteverket submission record for its period (extension_data
--     agi_submission_YYYYMM). The submit chain posts the underlag and locks
--     the period for signing while the row is still 'generated', and turns it
--     pending_signature only after, so in that window the record is the only
--     sign that the declaration is out and may be signed. The caller reads its
--     company's records (extension_data_select is membership), so the check
--     sees them.
-- The delete stays the caller's own: no SECURITY DEFINER function, and the
-- writer-role trigger already on the table still runs. No grant changes:
-- authenticated holds DELETE on the table already; with no policy it matched
-- nothing.

DROP POLICY IF EXISTS agi_delete_unfiled ON public.agi_declarations;

CREATE POLICY agi_delete_unfiled ON public.agi_declarations
  FOR DELETE TO authenticated
  USING (
    company_id = public.current_active_company_id()
    AND public.current_user_can_write()
    AND status = 'generated'
    AND submitted_at IS NULL
    AND kvittensnummer IS NULL
    AND tax_payment_file_generated_at IS NULL
    AND tax_paid_at IS NULL
    AND tax_payment_journal_entry_id IS NULL
    AND NOT EXISTS (
      SELECT 1
      FROM public.extension_data submission
      WHERE submission.company_id = agi_declarations.company_id
        AND submission.extension_id = 'skatteverket'
        AND submission.key IN (
          'agi_submission_' || agi_declarations.period_year::text
            || lpad(agi_declarations.period_month::text, 2, '0'),
          'agi_submission_' || agi_declarations.period_year::text
            || '-' || lpad(agi_declarations.period_month::text, 2, '0')
        )
    )
  );

COMMENT ON POLICY agi_delete_unfiled ON public.agi_declarations IS
  'A payroll writer of the active company deletes a declaration that is only generated: never filed, exported or signed, no tax paid from it, and no underlag of its period with Skatteverket. Used when a salary run steps back (run-status-recall.ts).';
