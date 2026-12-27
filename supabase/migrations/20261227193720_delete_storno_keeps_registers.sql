SELECT set_config('lock_timeout', '5s', true);

-- Radera verifikat on a storno: a payment or a planenlig avskrivning never
-- comes back without the register it belongs to.
-- pg-test: tests/pg/delete-last-voucher-storno-registers.pg.test.ts
--
-- Deleting a storno posts the verifikat it reversed again. For a bank row, a
-- tax account row and a supplier invoice's registration, delete_last_voucher
-- hands the row back to that verifikat, or refuses when it was booked again.
-- Two kinds of verifikat had no such branch:
--
-- 1. A payment (invoice_paid, invoice_cash_payment and the supplier pair, a
--    samlingsverifikat and a correction of one included). Its storno removes
--    the payment row, opens the invoice and frees the bank row. Deleting the
--    storno brought the payment back into the ledger only: the invoice still
--    read as unpaid and the bank row as not booked, so the same money could be
--    booked, or paid, once more. It is now refused by the registered name
--    JOURNAL_ENTRY_DELETE_PAYMENT_STORNO, and the payment is registered on the
--    invoice again instead. The payment rows are gone, and what an invoice has
--    left to pay is decided in the application (invoice-open-amount.ts), so
--    nothing is put back here.
-- 2. A planenlig avskrivning posted from the asset register. Its storno
--    releases the depreciation_schedules row. Deleting the storno left the row
--    released, so the register proposed the year again and booked it a second
--    time. The row is now linked to its verifikat again. When it was
--    depreciated again, or the asset was removed or disposed of since, the
--    delete is refused as JOURNAL_ENTRY_DELETE_DEPRECIATION_STORNO.
--
-- Deleting a correction of a customer payment now hands its payment rows back
-- to the verifikat it corrected, as its bank rows are, so undoing the whole
-- rättelse (the correction, then its storno) still works and leaves the
-- payment named by its verifikat.
--
-- No existing row changes. delete_last_voucher is its newest definition
-- copied, from 20261226230000_delete_last_voucher_below_cancelled;
-- only the four additions above differ (two refusals, two hand-backs). The
-- signature, SECURITY DEFINER, search_path and the grants are restated exactly
-- (authenticated, service_role; not PUBLIC or anon), and what it answers is
-- unchanged.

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
  v_max_status       text;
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
  v_lock_date            date;
  v_spend_refusal        text;
  v_schedule_ids         uuid[];
  v_schedules_free       boolean;
  v_returned_payment_ids uuid[];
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

    PERFORM set_config('gnubok.allow_delete', '', true);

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

  -- The highest number the series holds, whatever became of its verifikat: a
  -- cancelled one keeps its number (see the file header). Drafts hold none.
  SELECT voucher_number, status INTO v_max_voucher, v_max_status
  FROM journal_entries
  WHERE company_id = p_company_id
    AND fiscal_period_id = v_entry.fiscal_period_id
    AND voucher_series = v_entry.voucher_series
    AND status <> 'draft'
  ORDER BY voucher_number DESC
  LIMIT 1;

  IF v_entry.voucher_number != v_max_voucher AND v_max_status = 'cancelled' THEN
    RAISE EXCEPTION 'Kan bara radera det sista verifikatet i serien. % har nummer % men senaste är %, som är avbrutet men behåller sitt nummer. Återför verifikatet med storno i stället.',
      v_entry.voucher_series, v_entry.voucher_number, v_max_voucher;
  END IF;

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

  -- Half of a month end's currency revaluation pair is undone only whole,
  -- by a storno of each half on its own date: the two turn each other back
  -- across the month end, and the half left after a delete would stand
  -- alone (is_month_end_revaluation_half). A draft of one was deleted above
  -- as any draft is.
  IF public.is_month_end_revaluation_half(p_entry_id) THEN
    RAISE EXCEPTION 'Verifikatet är ena halvan av valutaomvärderingen per månadsskifte och dess återföring, som tar ut varandra över månadsskiftet, och raderas inte ensamt. Makulera båda verifikaten, vart och ett på sitt eget datum.'
      USING ERRCODE = 'P0001',
            HINT = 'fx_monthly_revaluation_pair',
            DETAIL = p_entry_id::text;
  END IF;

  -- The verifikat a K3 transition was booked with, which k3_transitions
  -- names once commit_k3_transition has posted it, is corrected by a storno
  -- (BFL 5 kap. 5 §), never deleted: the delete would take the transition
  -- and its split records with it (ON DELETE CASCADE) and leave the
  -- components the splits made on the assets (K3 35.18). The storno opens
  -- the transition again with its splits (see the file header).
  IF EXISTS (
    SELECT 1
    FROM k3_transitions t
    WHERE t.company_id = p_company_id
      AND t.journal_entry_id = p_entry_id
  ) THEN
    RAISE EXCEPTION 'JOURNAL_ENTRY_DELETE_K3_TRANSITION'
      USING ERRCODE = 'PT409',
            HINT = 'Reverse the transition voucher (storno): the transition opens again with its component splits and is booked again.',
            DETAIL = p_entry_id::text;
  END IF;

  -- A card expense keeps every verifikat that booked it
  -- (spend_item_entry_delete_refusal, see the file header): the verifikat it
  -- is linked to once it was booked before, corrected by a storno, and a
  -- storno of a verifikat that released it, which stays. A first booking,
  -- and a storno of the verifikat the link still names, are deleted as
  -- before.
  v_spend_refusal := public.spend_item_entry_delete_refusal(p_company_id, p_entry_id);
  IF v_spend_refusal = 'JOURNAL_ENTRY_DELETE_SPEND_ITEM_LINK' THEN
    RAISE EXCEPTION 'JOURNAL_ENTRY_DELETE_SPEND_ITEM_LINK'
      USING ERRCODE = 'PT409',
            HINT = 'Reverse the voucher (storno) instead: the card expense can then be linked to a voucher booked after the storno.',
            DETAIL = p_entry_id::text;
  ELSIF v_spend_refusal = 'JOURNAL_ENTRY_DELETE_SPEND_ITEM_STORNO' THEN
    RAISE EXCEPTION 'JOURNAL_ENTRY_DELETE_SPEND_ITEM_STORNO'
      USING ERRCODE = 'PT409',
            HINT = 'The storno stays, as a storno is never reversed. If the card expense is booked wrong, reverse the voucher it is linked to now.',
            DETAIL = p_entry_id::text;
  END IF;

  -- The company's lock date, as enforce_company_lock_date reads it for a new
  -- verifikat. Read after the lock on the fiscal year's row above: see the
  -- file header.
  SELECT cs.bookkeeping_locked_through INTO v_lock_date
  FROM company_settings cs
  WHERE cs.company_id = p_company_id;

  IF v_lock_date IS NOT NULL AND v_entry.entry_date <= v_lock_date THEN
    RAISE EXCEPTION 'Bokföringen är låst t.o.m. %: använd rättelseverifikat (storno).', v_lock_date;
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
  -- payment verifikat this is but that has no payment row gives back only
  -- what its other payment rows do not account for, as the TS sync does:
  -- all of it when it has no rows, nothing when they account for it all.
  -- Locked first: the next statement's snapshot then holds every payment.
  PERFORM 1
  FROM supplier_invoices si
  WHERE si.company_id = p_company_id
    AND (si.payment_journal_entry_id = p_entry_id
         OR si.id IN (SELECT (p ->> 'supplier_invoice_id')::uuid FROM jsonb_array_elements(v_removed_payments) p))
  ORDER BY si.id
  FOR UPDATE;

  WITH share AS (
    SELECT (p ->> 'supplier_invoice_id')::uuid AS invoice_id,
           SUM((p ->> 'amount')::numeric)      AS amount
    FROM jsonb_array_elements(v_removed_payments) p
    GROUP BY 1
  ),
  target AS (
    SELECT si.id,
           -- A row of an invoice below zero is negative (20261210002000):
           -- its revert stays on that side of zero, as every other does.
           CASE WHEN k.stands THEN si.paid_amount
                WHEN s.amount IS NULL AND o.amount IS NOT NULL THEN o.amount
                WHEN COALESCE(s.amount, si.paid_amount) < 0
                THEN LEAST(ROUND(si.paid_amount - COALESCE(s.amount, si.paid_amount), 2), 0)
                ELSE GREATEST(ROUND(si.paid_amount - COALESCE(s.amount, si.paid_amount), 2), 0)
           END AS new_paid,
           k.stands
    FROM supplier_invoices si
    LEFT JOIN share s ON s.invoice_id = si.id
    LEFT JOIN LATERAL (
      SELECT ROUND(SUM(sip.amount), 2) AS amount,
             CASE WHEN si.paid_amount < 0
                  THEN ROUND(si.paid_amount - SUM(sip.amount), 2) >= 0
                  ELSE ROUND(si.paid_amount - SUM(sip.amount), 2) <= 0
             END AS stands
      FROM supplier_invoice_payments sip
      WHERE sip.supplier_invoice_id = si.id
        AND sip.company_id = p_company_id
    ) o ON true
    -- Nothing moves when no payment row of this verifikat's is removed and
    -- either the other payments account for all that is paid, or the invoice
    -- came from another system with paid amount on its own side of zero that
    -- no row accounts for: that may be the migrated payment and not this
    -- verifikat's, so nothing is taken back (paidWithoutRow answers
    -- 'unexplained' in payment-sync.ts, and the storno leaves the invoice as
    -- it is). With no rows at all, the paid amount itself is what no row
    -- accounts for.
    CROSS JOIN LATERAL (
      SELECT s.amount IS NULL AND (
               COALESCE(o.stands, false)
               OR (NOT COALESCE(o.stands, si.paid_amount = 0)
                   AND EXISTS (
                     SELECT 1
                     FROM migration_source_records msr
                     WHERE msr.company_id = p_company_id
                       AND msr.resource = 'supplierInvoices'
                       AND msr.target_id = si.id
                   ))
             ) AS stands
    ) k
    WHERE si.company_id = p_company_id
      AND (s.invoice_id IS NOT NULL OR si.payment_journal_entry_id = p_entry_id)
    FOR UPDATE OF si
  ),
  reverted AS (
    UPDATE supplier_invoices si
    SET paid_amount      = t.new_paid,
        -- A credited invoice has nothing left to pay, and one whose
        -- registration was undone ('reversed') owes nothing: only what is
        -- paid on it goes back, its status and its rest stay.
        remaining_amount = CASE
          WHEN t.stands OR si.status IN ('credited', 'reversed') THEN si.remaining_amount
          ELSE ROUND(si.total - t.new_paid, 2)
        END,
        -- Back to what the row's own facts say. 'approved' only if someone
        -- attested it: a privately paid invoice is inserted as 'paid' and was
        -- never approved, so claiming 'approved' would invent an attest.
        status = CASE
          WHEN t.stands OR si.status IN ('credited', 'reversed') THEN si.status
          WHEN t.new_paid <> 0 THEN 'partially_paid'
          WHEN si.due_date IS NOT NULL AND si.due_date < CURRENT_DATE THEN 'overdue'
          WHEN si.approved_at IS NOT NULL THEN 'approved'
          ELSE 'registered'
        END,
        paid_at = CASE WHEN t.stands OR t.new_paid <> 0 THEN si.paid_at ELSE NULL END,
        payment_journal_entry_id = CASE
          WHEN si.payment_journal_entry_id = p_entry_id THEN NULL
          ELSE si.payment_journal_entry_id
        END,
        -- "Paid with private funds" describes a payment. With nothing paid
        -- it is no longer true, and the row is an ordinary unpaid invoice.
        paid_with_private_funds = CASE WHEN t.stands OR t.new_paid <> 0 THEN si.paid_with_private_funds ELSE false END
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

    -- The storno of a payment took the payment off its invoice, or off every
    -- invoice of a samlingsverifikat: the payment row is gone, the invoice is
    -- open again and the bank row is free. Bringing the payment back would
    -- leave it in the books with nothing it paid, so the storno stays and the
    -- payment is registered again. It is brought back only where the invoice
    -- still counts it: a payment row or the supplier invoice names it (its
    -- correction was deleted first), or it is a customer payment that never
    -- had a row and is still in what the invoice has as paid, read as
    -- paidWithoutRow does (payment-sync.ts). Refused before anything moves.
    IF v_root_source_type IN ('invoice_paid', 'invoice_cash_payment',
                              'supplier_invoice_paid', 'supplier_invoice_cash_payment')
       AND NOT EXISTS (SELECT 1 FROM invoice_payments ip
                       WHERE ip.company_id = p_company_id AND ip.journal_entry_id = v_entry.reverses_id)
       AND NOT EXISTS (SELECT 1 FROM supplier_invoice_payments sp
                       WHERE sp.company_id = p_company_id AND sp.journal_entry_id = v_entry.reverses_id)
       AND NOT EXISTS (SELECT 1 FROM supplier_invoices si
                       WHERE si.company_id = p_company_id AND si.payment_journal_entry_id = v_entry.reverses_id)
       AND NOT EXISTS (
         SELECT 1
         FROM invoices i
         CROSS JOIN LATERAL (
           SELECT ROUND(i.paid_amount - COALESCE(SUM(ip.amount), 0), 2) AS unrowed
           FROM invoice_payments ip
           WHERE ip.invoice_id = i.id AND ip.company_id = p_company_id
         ) p
         WHERE v_root_source_type IN ('invoice_paid', 'invoice_cash_payment')
           AND i.id = v_root_source_id
           AND i.company_id = p_company_id
           AND p.unrowed <> 0
           AND SIGN(p.unrowed) = SIGN(i.paid_amount)
           AND NOT EXISTS (
             SELECT 1 FROM migration_source_records msr
             WHERE msr.company_id = p_company_id
               AND msr.resource = 'salesInvoices'
               AND msr.target_id = i.id
           )
       ) THEN
      RAISE EXCEPTION 'JOURNAL_ENTRY_DELETE_PAYMENT_STORNO'
        USING ERRCODE = 'PT409',
              HINT = 'The storno took the payment off the invoice: register the payment on the invoice again instead.',
              DETAIL = p_entry_id::text;
    END IF;

    -- A planenlig avskrivning posted from the asset register: the storno
    -- released its depreciation_schedules row (reverseEntry), and
    -- audit_depreciation_schedule_release kept what the row said. The row
    -- goes back to its verifikat below. Refused when it cannot: the year was
    -- depreciated again, or the asset was removed or disposed of since the
    -- storno. The verifikat would then stand beside a register without it.
    IF v_original_source_type = 'year_end' THEN
      SELECT array_agg(DISTINCT a.record_id) INTO v_schedule_ids
      FROM audit_log a
      WHERE a.company_id = p_company_id
        AND a.table_name = 'depreciation_schedules'
        AND a.action = 'UPDATE'
        AND a.old_state ->> 'journal_entry_id' = v_entry.reverses_id::text;

      IF v_schedule_ids IS NOT NULL THEN
        -- Locked first: commit_asset_depreciation takes the same row.
        PERFORM 1 FROM depreciation_schedules ds
        WHERE ds.id = ANY (v_schedule_ids)
        ORDER BY ds.id
        FOR UPDATE;

        SELECT bool_and(EXISTS (
                 SELECT 1
                 FROM depreciation_schedules ds
                 JOIN assets s ON s.id = ds.asset_id AND s.company_id = p_company_id
                 LEFT JOIN journal_entries d ON d.id = s.disposal_journal_entry_id
                 WHERE ds.id = (a.old_state ->> 'id')::uuid
                   AND ds.company_id = p_company_id
                   AND (ds.journal_entry_id IS NULL OR ds.journal_entry_id = v_entry.reverses_id)
                   AND ds.planned_depreciation = (a.old_state ->> 'planned_depreciation')::numeric
                   AND (d.id IS NULL OR d.created_at < v_entry.created_at)
               )) INTO v_schedules_free
        FROM audit_log a
        WHERE a.company_id = p_company_id
          AND a.table_name = 'depreciation_schedules'
          AND a.action = 'UPDATE'
          AND a.old_state ->> 'journal_entry_id' = v_entry.reverses_id::text;

        IF NOT v_schedules_free THEN
          RAISE EXCEPTION 'JOURNAL_ENTRY_DELETE_DEPRECIATION_STORNO'
            USING ERRCODE = 'PT409',
                  HINT = 'The depreciation was booked again, or the asset is no longer in the register: the storno stays.',
                  DETAIL = p_entry_id::text;
        END IF;
      END IF;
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

    -- The depreciation is in the register again: the row names its verifikat,
    -- so the year is not proposed and booked a second time.
    IF v_schedule_ids IS NOT NULL THEN
      UPDATE depreciation_schedules ds
      SET journal_entry_id = v_entry.reverses_id,
          posted_at        = COALESCE(o.committed_at, now())
      FROM journal_entries o
      WHERE o.id = v_entry.reverses_id
        AND ds.id = ANY (v_schedule_ids)
        AND ds.company_id = p_company_id
        AND ds.journal_entry_id IS NULL;

      v_snapshot := jsonb_set(
        v_snapshot, '{register_effects,reanchored_depreciation_schedule_ids}', to_jsonb(v_schedule_ids), true
      );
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

    -- The customer payment rows correctEntry moved to the correction
    -- (relinkPaymentRowsToEntry) go back too: left to the FK they named no
    -- verifikat, and the payment, brought back by deleting its storno, had
    -- none. A supplier payment's rows were removed above, and its invoice is
    -- open again.
    WITH returned AS (
      UPDATE invoice_payments ip
      SET journal_entry_id = v_entry.correction_of_id
      WHERE ip.company_id = p_company_id
        AND ip.journal_entry_id = p_entry_id
        AND NOT EXISTS (
          SELECT 1 FROM invoice_payments x
          WHERE x.invoice_id = ip.invoice_id
            AND x.journal_entry_id = v_entry.correction_of_id
        )
      RETURNING ip.id
    )
    SELECT array_agg(id) INTO v_returned_payment_ids FROM returned;

    IF v_returned_payment_ids IS NOT NULL THEN
      v_snapshot := jsonb_set(
        v_snapshot, '{register_effects,returned_invoice_payment_ids}', to_jsonb(v_returned_payment_ids), true
      );
    END IF;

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

  PERFORM set_config('gnubok.allow_delete', '', true);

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

REVOKE ALL ON FUNCTION public.delete_last_voucher(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_last_voucher(uuid, uuid) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
