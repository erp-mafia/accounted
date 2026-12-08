-- delete_last_voucher: deleting the correction of a supplier invoice
-- registration whose storno still stands clears the invoice's pointer instead
-- of handing it to the reversed registration, and deleting a storno of a
-- correction of a registration hands the pointer back.
--
-- The gap. correctEntry posts a storno of the original and a correction
-- (correction_of_id = the original), and moves
-- supplier_invoices.registration_journal_entry_id to the correction.
-- Deleting only the correction (the last voucher in its series) handed the
-- pointer back to correction_of_id (20261126233000), while the storno left
-- the original reversed. The invoice then named a reversed registration, a
-- state a storno never leaves: the reversal hook of a registration
-- (lib/supplier-invoices/registration-reversal.ts, followsCorrection) clears
-- the pointer after a storno of the registration or of a correction of it.
-- Ta bort on the invoice refused it as booked (SI_DELETE_HAS_BOOKING),
-- Bokför refused it as already booked (SI_BOOK_ALREADY_BOOKED), and a
-- reversed verifikat cannot be stornoed. Once another voucher took the
-- series, the storno could no longer be deleted either, and nothing in the
-- app could free the invoice.
-- The storno branch (20261127180000) hands the pointer back only when the
-- original is a registration itself, so deleting the storno of a correction
-- of a registration posted the correction again while the invoice named
-- nothing until Bokför's hand-back (lib/supplier-invoices/standing-registration.ts).
--
-- The fix, company-scoped, each matching no row when it does not apply:
--   1. The root of the rättelse chain is read once: the verifikat the storno
--      reverses or the correction corrects, followed over correction_of_id
--      to the one that corrects nothing, at most 10 hops, as
--      correctedOriginalOf (lib/core/bookkeeping/correction-chain.ts) walks
--      it for the reversal hooks.
--   2. Deleting a correction: when the verifikat it corrects is not posted
--      and the chain's root is a 'supplier_invoice_registered' verifikat, the
--      invoice the root's source_id names, if it names the correction, names
--      nothing, as the reversal hook leaves it. Named in the audit snapshot's
--      register_effects as released_supplier_invoice_ids. Keyed to the
--      root's source_id because that is the invoice 3 can hand back. Every
--      other invoice that names the correction goes back to the verifikat it
--      corrects, as before: one booked on a verifikat of another type, whose
--      storno leaves the pointer as it is, one that names a registration not
--      booked from it, and any invoice when the corrected verifikat is still
--      posted.
--   3. Deleting a storno: the invoice is handed back when the original is a
--      registration or a correction whose chain's root is one, the invoice
--      being the one the root's source_id names. The conditions are
--      unchanged: an invoice of the company that names no registration
--      verifikat and is not retired.
--   4. Deleting a storno, refused: in the same case, when that invoice names
--      another verifikat that is posted. The storno cleared the pointer and
--      Bokför booked the invoice again (since 2, also after a deleted
--      correction); posting the original again would book the purchase
--      twice. Refused before anything moves, as a bank row booked again
--      since is (the refusal just above it), with the same way out: delete
--      or reverse the new booking first.
--
-- Triggers that fire on the update in 2 are those listed in 20261127180000
-- for the update in 3, and pass the same way: the writer-role gate (the row
-- is p_company_id's), the audit trigger, guard_kontantmetod_carry_link
-- (fires on a changed pointer that was set, and refuses only when the old
-- pointer is a posted kontantmetod carry; a correction is never one),
-- guard_self_billing_identity (none of its columns is written) and
-- block_migration_reset_source_mutation (as the same trigger on
-- journal_entries refuses the rest of the delete). The foreign key would
-- have set the pointer NULL with the delete anyway; it is written here so
-- the snapshot names it.
--
-- Everything else is byte-for-byte the function in 20261127180000 (prod body
-- md5 c2fafe67f6d2f767a8b14894535fd125 verified 2026-12-08): the
-- last-in-series rule, the owner/admin gate, the period checks, the register
-- checks and reverts, the bank row and tax row of a deleted storno, the
-- returns of a deleted correction and the audit snapshot. What changes: four
-- declarations, the chain read before the storno branch, the refusal after
-- the bank row's, the storno branch's hand-back condition, and the release
-- ahead of the correction branch's supplier invoice update. CREATE OR REPLACE
-- with an unchanged signature, so grants are retained; no table, column,
-- constraint or index changes.
--
-- pg-test: tests/pg/delete-last-voucher-correction-releases-registration.pg.test.ts

CREATE OR REPLACE FUNCTION public.delete_last_voucher(p_company_id uuid, p_entry_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_entry            record;
  v_period           record;
  v_max_voucher      integer;
  v_ref_count        integer;
  v_caller_role      text;
  v_snapshot         jsonb;
  v_lines_snapshot   jsonb;
  v_is_period_ib     boolean := false;
  v_claim_ids        uuid[];
  v_removed_payments jsonb := '[]'::jsonb;
  v_touched_invoices uuid[];
  v_register_effects jsonb := '{}'::jsonb;
  v_original_source_type text;
  v_original_source_id   uuid;
  v_row_id               uuid;
  v_row_entry_id         uuid;
  v_row_ignored          boolean;
  v_row_elsewhere        boolean := false;
  v_returned_tax_row_ids uuid[];
  v_tax_row_id           uuid;
  v_relinked_invoice_id  uuid;
  v_root_source_type     text;
  v_root_source_id       uuid;
  v_corrected_status     text;
  v_released_invoice_ids uuid[];
BEGIN
  SELECT cm.role INTO v_caller_role
  FROM company_members cm
  WHERE cm.company_id = p_company_id
    AND cm.user_id = auth.uid();

  IF v_caller_role IS NULL OR v_caller_role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'Only company owners and admins can delete vouchers';
  END IF;

  SELECT * INTO v_entry
  FROM journal_entries
  WHERE id = p_entry_id
    AND company_id = p_company_id
  FOR UPDATE;

  IF v_entry IS NULL THEN
    RAISE EXCEPTION 'Journal entry not found';
  END IF;

  IF v_entry.status NOT IN ('posted', 'draft') THEN
    RAISE EXCEPTION 'Only posted or draft entries can be deleted (current status: %)', v_entry.status;
  END IF;

  SELECT jsonb_agg(to_jsonb(l)) INTO v_lines_snapshot
  FROM journal_entry_lines l
  WHERE l.journal_entry_id = p_entry_id;

  v_snapshot := to_jsonb(v_entry) || jsonb_build_object('lines', COALESCE(v_lines_snapshot, '[]'::jsonb));

  IF v_entry.status = 'draft' THEN
    PERFORM set_config('gnubok.allow_delete', 'true', true);

    UPDATE document_attachments
    SET journal_entry_id = NULL
    WHERE journal_entry_id = p_entry_id;

    DELETE FROM journal_entries WHERE id = p_entry_id;

    INSERT INTO audit_log (user_id, company_id, action, table_name, record_id, actor_id, old_state, description)
    VALUES (
      v_entry.user_id,
      p_company_id,
      'DELETE',
      'journal_entries',
      p_entry_id,
      auth.uid(),
      v_snapshot,
      'Deleted draft journal entry (delete_last_voucher RPC, caller: ' || auth.uid() || ')'
    );

    RETURN jsonb_build_object(
      'deleted', true,
      'voucher_series', v_entry.voucher_series,
      'voucher_number', v_entry.voucher_number,
      'was_draft', true
    );
  END IF;

  SELECT * INTO v_period
  FROM fiscal_periods
  WHERE id = v_entry.fiscal_period_id
  FOR UPDATE;

  IF v_period.is_closed THEN
    RAISE EXCEPTION 'Cannot delete voucher in a closed fiscal period';
  END IF;

  IF v_period.locked_at IS NOT NULL THEN
    RAISE EXCEPTION 'Cannot delete voucher in a locked fiscal period';
  END IF;

  PERFORM 1 FROM voucher_sequences
  WHERE company_id = p_company_id
    AND fiscal_period_id = v_entry.fiscal_period_id
    AND voucher_series = v_entry.voucher_series
  FOR UPDATE;

  SELECT MAX(voucher_number) INTO v_max_voucher
  FROM journal_entries
  WHERE company_id = p_company_id
    AND fiscal_period_id = v_entry.fiscal_period_id
    AND voucher_series = v_entry.voucher_series
    AND status NOT IN ('cancelled', 'draft');

  IF v_entry.voucher_number != v_max_voucher THEN
    RAISE EXCEPTION 'Kan bara radera det sista verifikatet i serien. % har nummer % men senaste är %',
      v_entry.voucher_series, v_entry.voucher_number, v_max_voucher;
  END IF;

  SELECT COUNT(*) INTO v_ref_count
  FROM journal_entries
  WHERE company_id = p_company_id
    AND status != 'cancelled'
    AND (reverses_id = p_entry_id OR correction_of_id = p_entry_id);

  IF v_ref_count > 0 THEN
    RAISE EXCEPTION 'Cannot delete: other entries reference this voucher (% references)',
      v_ref_count;
  END IF;

  -- A correction carries the pointer of the utlagg correctEntry moved off the
  -- original. Returned here, ahead of the register checks: they read a claim
  -- that names this verifikat as its own, refused when paid out and removed
  -- with the verifikat, and this claim's verifikat is the original again. A
  -- refusal further down rolls this back with everything else.
  IF v_entry.correction_of_id IS NOT NULL THEN
    UPDATE expense_claims
    SET journal_entry_id = v_entry.correction_of_id
    WHERE company_id = p_company_id
      AND journal_entry_id = p_entry_id;
  END IF;

  -- ===== Registers that hang on this verifikat (see the file header) =====
  -- Refusals first, mutations after: nothing below may change a row before
  -- every reason to refuse the whole delete has been checked.

  -- Utlagg, by the forward FK and by the entry's own source link (covers a
  -- failed back-link write). Locked: create_expense_payout_batch and
  -- settle_expense_claims_via_salary_run lock the same rows, so payout state
  -- cannot appear between this check and the delete.
  SELECT array_agg(c.id) INTO v_claim_ids
  FROM (
    SELECT ec.id
    FROM expense_claims ec
    WHERE ec.company_id = p_company_id
      AND (
        ec.journal_entry_id = p_entry_id
        OR (v_entry.source_type = 'expense_claim' AND ec.id = v_entry.source_id)
      )
    FOR UPDATE
  ) c;

  IF v_claim_ids IS NOT NULL THEN
    -- Money that has moved outranks the delete. Refuse here, while the
    -- verifikat still exists, instead of leaving a paid claim without one.
    IF EXISTS (
      SELECT 1 FROM expense_claims ec
      WHERE ec.id = ANY (v_claim_ids)
        AND (ec.status = 'paid' OR ec.payout_batch_id IS NOT NULL)
    ) THEN
      RAISE EXCEPTION 'Verifikatet kan inte raderas: utlägget är redan utbetalt eller ligger i en utbetalning. Ångra utbetalningen först.';
    END IF;

    -- Any payslip line, draft included: deleting a verifikat is not a request
    -- to change a salary run. The register's own delete handles a draft line.
    IF EXISTS (
      SELECT 1 FROM salary_line_items sli
      WHERE sli.source_expense_claim_id = ANY (v_claim_ids)
    ) THEN
      RAISE EXCEPTION 'Verifikatet kan inte raderas: utlägget ligger på ett lönebesked. Ta bort raden från lönebeskedet först.';
    END IF;
  END IF;

  -- Supplier payment rows on this entry, by FK. Removed by id and kept whole
  -- in the snapshot: the table has no audit trigger of its own.
  WITH removed AS (
    DELETE FROM supplier_invoice_payments sip
    WHERE sip.company_id = p_company_id
      AND sip.journal_entry_id = p_entry_id
    RETURNING sip.*
  )
  SELECT COALESCE(jsonb_agg(to_jsonb(r)), '[]'::jsonb) INTO v_removed_payments
  FROM removed r;

  -- Revert each invoice by exactly its removed share. An invoice whose
  -- payment verifikat this is but that has no payment row (cash payment:
  -- always a full payment) is reverted in full, as the TS sync does.
  WITH share AS (
    SELECT (p ->> 'supplier_invoice_id')::uuid AS invoice_id,
           SUM((p ->> 'amount')::numeric)      AS amount
    FROM jsonb_array_elements(v_removed_payments) p
    GROUP BY 1
  ),
  target AS (
    SELECT si.id,
           GREATEST(ROUND(si.paid_amount - COALESCE(s.amount, si.paid_amount), 2), 0) AS new_paid
    FROM supplier_invoices si
    LEFT JOIN share s ON s.invoice_id = si.id
    WHERE si.company_id = p_company_id
      AND (s.invoice_id IS NOT NULL OR si.payment_journal_entry_id = p_entry_id)
    FOR UPDATE OF si
  ),
  reverted AS (
    UPDATE supplier_invoices si
    SET paid_amount      = t.new_paid,
        remaining_amount = ROUND(si.total - t.new_paid, 2),
        -- Back to what the row's own facts say. 'approved' only if someone
        -- attested it: a privately paid invoice is inserted as 'paid' and was
        -- never approved, so claiming 'approved' would invent an attest.
        status = CASE
          WHEN t.new_paid > 0 THEN 'partially_paid'
          WHEN si.due_date IS NOT NULL AND si.due_date < CURRENT_DATE THEN 'overdue'
          WHEN si.approved_at IS NOT NULL THEN 'approved'
          ELSE 'registered'
        END,
        paid_at = CASE WHEN t.new_paid > 0 THEN si.paid_at ELSE NULL END,
        payment_journal_entry_id = CASE
          WHEN si.payment_journal_entry_id = p_entry_id THEN NULL
          ELSE si.payment_journal_entry_id
        END,
        -- "Paid with private funds" describes a payment. With nothing paid
        -- it is no longer true, and the row is an ordinary unpaid invoice.
        paid_with_private_funds = CASE WHEN t.new_paid > 0 THEN si.paid_with_private_funds ELSE false END
    FROM target t
    WHERE si.id = t.id
    RETURNING si.id
  )
  SELECT array_agg(id) INTO v_touched_invoices FROM reverted;

  -- Release the bank lines: the pointer FK clears itself on delete, but
  -- supplier_invoice_id / category / is_business do not, and they keep the
  -- line out of the inbox. Only lines tied to this entry or its payment rows.
  UPDATE transactions t
  SET journal_entry_id    = NULL,
      supplier_invoice_id = NULL,
      is_business         = NULL,
      category            = NULL
  WHERE t.company_id = p_company_id
    AND v_touched_invoices IS NOT NULL
    AND t.supplier_invoice_id = ANY (v_touched_invoices)
    AND (
      t.journal_entry_id = p_entry_id
      OR t.id IN (
        SELECT (p ->> 'transaction_id')::uuid
        FROM jsonb_array_elements(v_removed_payments) p
        WHERE p ->> 'transaction_id' IS NOT NULL
      )
    );

  -- Eligibility was settled above, under lock. salary_line_items is
  -- ON DELETE RESTRICT, so a line that appeared anyway still refuses here.
  IF v_claim_ids IS NOT NULL THEN
    DELETE FROM expense_claims ec
    WHERE ec.company_id = p_company_id
      AND ec.id = ANY (v_claim_ids);
  END IF;

  v_register_effects := jsonb_build_object(
    'removed_expense_claim_ids',       COALESCE(to_jsonb(v_claim_ids), '[]'::jsonb),
    'removed_supplier_payments',       v_removed_payments,
    'reverted_supplier_invoice_ids',   COALESCE(to_jsonb(v_touched_invoices), '[]'::jsonb)
  );
  v_snapshot := v_snapshot || jsonb_build_object('register_effects', v_register_effects);

  -- The original the rättelse chain starts from: the verifikat this storno
  -- reverses or this correction corrects, followed over correction_of_id to
  -- the one that corrects nothing, at most 10 hops counted from the
  -- verifikat the storno reverses or from this correction, as
  -- correctedOriginalOf (lib/core/bookkeeping/correction-chain.ts) walks it
  -- for the reversal hooks. A verifikat that is not a correction is its own
  -- root. A chain that does not end within the hops gives no root.
  IF COALESCE(v_entry.correction_of_id, v_entry.reverses_id) IS NOT NULL THEN
    WITH RECURSIVE chain AS (
      SELECT e.id, e.correction_of_id, e.source_type, e.source_id,
             CASE WHEN v_entry.correction_of_id IS NOT NULL THEN 1 ELSE 0 END AS hops
      FROM journal_entries e
      WHERE e.id = COALESCE(v_entry.correction_of_id, v_entry.reverses_id)
        AND e.company_id = p_company_id
      UNION ALL
      SELECT p.id, p.correction_of_id, p.source_type, p.source_id, c.hops + 1
      FROM chain c
      JOIN journal_entries p
        ON p.id = c.correction_of_id
       AND p.company_id = p_company_id
      WHERE c.hops < 10
    )
    SELECT c.source_type, c.source_id
    INTO v_root_source_type, v_root_source_id
    FROM chain c
    WHERE c.correction_of_id IS NULL
    LIMIT 1;
  END IF;

  IF v_entry.reverses_id IS NOT NULL THEN
    -- Deleting a storno brings its original back as posted. When the original
    -- booked a bank row, that row was released when it was un-booked (pointer,
    -- is_business and category cleared). Without the row the original is a
    -- posted verifikat its bank row does not know about: the row waits in
    -- Att bokfora and a second booking books the money twice.
    SELECT o.source_type, o.source_id
    INTO v_original_source_type, v_original_source_id
    FROM journal_entries o
    WHERE o.id = v_entry.reverses_id
      AND o.company_id = p_company_id;

    IF v_original_source_type = 'bank_transaction' AND v_original_source_id IS NOT NULL THEN
      SELECT t.id, t.journal_entry_id, t.is_ignored
      INTO v_row_id, v_row_entry_id, v_row_ignored
      FROM transactions t
      WHERE t.id = v_original_source_id
        AND t.company_id = p_company_id
      FOR UPDATE;

      IF v_row_id IS NOT NULL THEN
        v_row_elsewhere :=
          (v_row_entry_id IS NOT NULL AND v_row_entry_id <> v_entry.reverses_id)
          OR EXISTS (SELECT 1 FROM transaction_voucher_links l
                     WHERE l.transaction_id = v_row_id AND l.journal_entry_id <> v_entry.reverses_id)
          OR EXISTS (SELECT 1 FROM invoice_payments ip
                     WHERE ip.transaction_id = v_row_id AND ip.journal_entry_id IS DISTINCT FROM v_entry.reverses_id)
          OR EXISTS (SELECT 1 FROM supplier_invoice_payments sp
                     WHERE sp.transaction_id = v_row_id AND sp.journal_entry_id IS DISTINCT FROM v_entry.reverses_id);

        -- The row was booked again after the storno: bringing the original
        -- back would book the same money twice. Refused before anything moves.
        IF v_row_elsewhere THEN
          RAISE EXCEPTION 'Verifikatet kan inte raderas: bankraden som det makulerade verifikatet bokade är bokförd igen. Radera eller makulera den nya bokningen först.';
        END IF;
      END IF;
    END IF;

    -- The same for a supplier invoice: the original is its registration, or
    -- a correction of it, and the invoice was booked on another verifikat
    -- that stands since the storno (Bokför after the storno cleared the
    -- pointer). Bringing the original back would book the purchase twice.
    -- Refused before anything moves.
    IF v_original_source_type IN ('supplier_invoice_registered', 'correction')
       AND v_root_source_type = 'supplier_invoice_registered'
       AND v_root_source_id IS NOT NULL
       AND EXISTS (
         SELECT 1
         FROM supplier_invoices si
         JOIN journal_entries b
           ON b.id = si.registration_journal_entry_id
          AND b.company_id = p_company_id
          AND b.status = 'posted'
         WHERE si.id = v_root_source_id
           AND si.company_id = p_company_id
           AND si.registration_journal_entry_id <> v_entry.reverses_id
       ) THEN
      RAISE EXCEPTION 'Verifikatet kan inte raderas: leverantörsfakturan som det makulerade verifikatet bokade är bokförd igen. Radera eller makulera den nya bokningen först.';
    END IF;

    PERFORM set_config('gnubok.allow_delete', 'true', true);
    UPDATE journal_entries
    SET status = 'posted', reversed_by_id = NULL
    WHERE id = v_entry.reverses_id
      AND company_id = p_company_id;

    -- The row follows its verifikat back, in the state the booking flows
    -- leave it in ('uncategorized' is the column default; the verifikat is the
    -- booking truth). A row the user ignored stays as the user left it.
    IF v_row_id IS NOT NULL AND v_row_entry_id IS NULL AND NOT COALESCE(v_row_ignored, false) THEN
      UPDATE transactions
      SET journal_entry_id = v_entry.reverses_id,
          is_business      = true,
          category         = 'uncategorized'
      WHERE id = v_row_id
        AND company_id = p_company_id
        AND journal_entry_id IS NULL;

      v_snapshot := jsonb_set(
        v_snapshot, '{register_effects,reanchored_transaction_id}', to_jsonb(v_row_id), true
      );
    END IF;

    -- A tax account booking ('tax_account', or 'system' from before that
    -- type) names its skattekonto row in source_id, and reverseEntry cleared
    -- the row's pointer. The row names the original again, and its proposal
    -- goes with the link as Koppla writes it. A row linked elsewhere or
    -- ignored since stays as it is. A 'system' verifikat that is not a tax
    -- account booking (a disposal, a component replacement) names no tax row
    -- and matches nothing.
    IF v_original_source_type IN ('tax_account', 'system') AND v_original_source_id IS NOT NULL THEN
      UPDATE skattekonto_transactions
      SET journal_entry_id           = v_entry.reverses_id,
          suggested_journal_entry_id = NULL,
          suggested_at               = NULL
      WHERE id = v_original_source_id
        AND company_id = p_company_id
        AND journal_entry_id IS NULL
        AND is_ignored = false
      RETURNING id INTO v_tax_row_id;

      IF v_tax_row_id IS NOT NULL THEN
        v_snapshot := jsonb_set(
          v_snapshot, '{register_effects,reanchored_tax_account_row_id}', to_jsonb(v_tax_row_id), true
        );
      END IF;
    END IF;

    -- A supplier invoice's registration names the invoice in source_id, and
    -- the storno cleared the invoice's pointer to it. The invoice names the
    -- original again, the pointer alone as Bokför's hand-back writes it. An
    -- invoice that names another verifikat (one that stands refused the
    -- delete above), or retired ('reversed': the undo of a failed
    -- registration), stays as it is. The original is the
    -- registration itself or a correction of it: the reversal hook follows a
    -- correction to its registration and clears the pointer the same way, so
    -- the invoice is the one the chain's root names.
    IF v_original_source_type IN ('supplier_invoice_registered', 'correction')
       AND v_root_source_type = 'supplier_invoice_registered'
       AND v_root_source_id IS NOT NULL THEN
      UPDATE supplier_invoices
      SET registration_journal_entry_id = v_entry.reverses_id
      WHERE id = v_root_source_id
        AND company_id = p_company_id
        AND registration_journal_entry_id IS NULL
        AND status <> 'reversed'
        AND reversed_at IS NULL
      RETURNING id INTO v_relinked_invoice_id;

      IF v_relinked_invoice_id IS NOT NULL THEN
        v_snapshot := jsonb_set(
          v_snapshot, '{register_effects,reanchored_supplier_invoice_id}', to_jsonb(v_relinked_invoice_id), true
        );
      END IF;
    END IF;
  END IF;

  -- #2364: a correction carries the bank anchors correctEntry moved off the
  -- original. Return them before the FKs drop them with the row (pointer:
  -- ON DELETE SET NULL, junction: ON DELETE CASCADE), so the original, once
  -- its storno is deleted too, still explains its bank rows.
  --
  -- It carries the pointers of the records it books the same way: the invoice
  -- (invoices.journal_entry_id, supplier_invoices.registration_journal_entry_id)
  -- and the inbox item it was booked from
  -- (invoice_inbox_items.created_journal_entry_id), all ON DELETE SET NULL.
  -- Returned to the original too, so each names the verifikat that books it
  -- once the storno is deleted as well. The utlagg went back above.
  IF v_entry.correction_of_id IS NOT NULL THEN
    UPDATE transactions
    SET journal_entry_id = v_entry.correction_of_id
    WHERE company_id = p_company_id
      AND journal_entry_id = p_entry_id;

    DELETE FROM transaction_voucher_links l
    WHERE l.company_id = p_company_id
      AND l.journal_entry_id = p_entry_id
      AND EXISTS (
        SELECT 1 FROM transaction_voucher_links x
        WHERE x.transaction_id = l.transaction_id
          AND x.journal_entry_id = v_entry.correction_of_id
      );

    UPDATE transaction_voucher_links
    SET journal_entry_id = v_entry.correction_of_id
    WHERE company_id = p_company_id
      AND journal_entry_id = p_entry_id;

    UPDATE invoices
    SET journal_entry_id = v_entry.correction_of_id
    WHERE company_id = p_company_id
      AND journal_entry_id = p_entry_id;

    -- A correction of a registration whose storno still stands: the
    -- registration stays reversed after this delete, and a supplier invoice
    -- never names a reversed registration (the reversal hook clears the
    -- pointer after a storno of it or of its correction). The invoice the
    -- registration was booked from (the chain root's source_id) names
    -- nothing instead, so it reads not booked and Bokför books it, and
    -- deleting the storno later hands it back (the storno branch above, by
    -- that same source_id). Any other invoice that names the correction is
    -- handed back to the verifikat it corrects, as before.
    SELECT o.status INTO v_corrected_status
    FROM journal_entries o
    WHERE o.id = v_entry.correction_of_id
      AND o.company_id = p_company_id;

    IF v_corrected_status IS DISTINCT FROM 'posted'
       AND v_root_source_type = 'supplier_invoice_registered'
       AND v_root_source_id IS NOT NULL THEN
      WITH released AS (
        UPDATE supplier_invoices
        SET registration_journal_entry_id = NULL
        WHERE id = v_root_source_id
          AND company_id = p_company_id
          AND registration_journal_entry_id = p_entry_id
        RETURNING id
      )
      SELECT array_agg(id) INTO v_released_invoice_ids FROM released;

      IF v_released_invoice_ids IS NOT NULL THEN
        v_snapshot := jsonb_set(
          v_snapshot, '{register_effects,released_supplier_invoice_ids}', to_jsonb(v_released_invoice_ids), true
        );
      END IF;
    END IF;

    UPDATE supplier_invoices
    SET registration_journal_entry_id = v_entry.correction_of_id
    WHERE company_id = p_company_id
      AND registration_journal_entry_id = p_entry_id;

    UPDATE invoice_inbox_items
    SET created_journal_entry_id = v_entry.correction_of_id
    WHERE company_id = p_company_id
      AND created_journal_entry_id = p_entry_id;

    -- The tax account rows the correction took over from the original
    -- (lib/skatteverket/handlers/tax-row-follows-correction.ts) go back the
    -- same way, the pointer alone as that move wrote it.
    WITH returned AS (
      UPDATE skattekonto_transactions
      SET journal_entry_id = v_entry.correction_of_id
      WHERE company_id = p_company_id
        AND journal_entry_id = p_entry_id
      RETURNING id
    )
    SELECT array_agg(id) INTO v_returned_tax_row_ids FROM returned;

    IF v_returned_tax_row_ids IS NOT NULL THEN
      v_snapshot := jsonb_set(
        v_snapshot, '{register_effects,returned_tax_account_row_ids}', to_jsonb(v_returned_tax_row_ids), true
      );
    END IF;
  END IF;

  v_is_period_ib := (v_period.opening_balance_entry_id = p_entry_id);
  IF v_is_period_ib THEN
    UPDATE fiscal_periods
    SET opening_balances_set = false
    WHERE id = v_entry.fiscal_period_id;

    UPDATE fiscal_periods
    SET opening_balance_entry_id = NULL
    WHERE id = v_entry.fiscal_period_id;
  END IF;

  UPDATE sie_imports
  SET opening_balance_entry_id = NULL
  WHERE opening_balance_entry_id = p_entry_id;

  PERFORM set_config('gnubok.allow_delete', 'true', true);

  UPDATE document_attachments
  SET journal_entry_id = NULL
  WHERE journal_entry_id = p_entry_id;

  DELETE FROM journal_entries WHERE id = p_entry_id;

  UPDATE voucher_sequences
  SET last_number = GREATEST(last_number - 1, 0)
  WHERE company_id = p_company_id
    AND fiscal_period_id = v_entry.fiscal_period_id
    AND voucher_series = v_entry.voucher_series;

  INSERT INTO audit_log (user_id, company_id, action, table_name, record_id, actor_id, old_state, description)
  VALUES (
    v_entry.user_id,
    p_company_id,
    'DELETE',
    'journal_entries',
    p_entry_id,
    auth.uid(),
    v_snapshot,
    'Deleted voucher ' || v_entry.voucher_series || v_entry.voucher_number ||
    CASE WHEN v_is_period_ib THEN ' (was period IB)' ELSE '' END ||
    ' (delete_last_voucher RPC, caller: ' || auth.uid() || ')'
  );

  RETURN jsonb_build_object(
    'deleted', true,
    'voucher_series', v_entry.voucher_series,
    'voucher_number', v_entry.voucher_number,
    'was_period_ib', v_is_period_ib
  );
END;
$function$;

NOTIFY pgrst, 'reload schema';
