import { NextResponse } from 'next/server'
import { eventBus } from '@/lib/events/bus'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { createLogger } from '@/lib/logger'
import {
  assertPaymentStornoTakesBackItsOwn,
  isCustomerPaymentSourceType,
  loadPaymentEntryLinks,
  syncInvoiceStatusFromPaymentEntry,
} from '@/lib/bookkeeping/payment-sync'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { CreateJournalEntrySchema } from '@/lib/api/schemas'
import { updateDraftJournalEntry } from '@/lib/core/bookkeeping/journal-entry-edits'
import { sessionFailureResponse } from '@/lib/operations/session'
import { bookkeepingErrorResponse } from '@/lib/bookkeeping/errors'
import { withAllLines } from '@/lib/bookkeeping/entry-lines'
import { planAgainAfterStornoDeleted } from '@/lib/bookkeeping/accruals/supplier-invoice-plans'
import { reanchorOrphanedSupplierInvoiceDocuments } from '@/lib/core/documents/supplier-invoice-underlag'
import { errorResponse, errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { dbError } from '@/lib/errors/db-error'
import { foreignKeyRefusal } from '@/lib/errors/foreign-key-refusal'
import { conflictCode } from '@/lib/errors/structured-errors'
import {
  SIE_DELETE_BLOCK_CODE,
  SPEND_ITEM_DELETE_BLOCK_CODE,
  readSieDeleteBlock,
  sieDeleteBlockFromDbError,
  spendItemDeleteBlockOf,
} from '@/lib/core/bookkeeping/voucher-delete-guard'

const logger = createLogger('journal-entries')

export const GET = withRouteContext<{ params: Promise<{ id: string }> }>(
  'bookkeeping.journal_entry.get',
  async (_request, { supabase, companyId }, { params }) => {
    const { id } = await params

    const { data, error } = await supabase
      .from('journal_entries')
      .select('*, lines:journal_entry_lines(*)')
      .eq('id', id)
      .eq('company_id', companyId)
      .single()

    if (error) {
      // PostgREST's "no rows" message is raw English; the user just needs to
      // know the verifikat is gone (matches JOURNAL_ENTRY_NOT_FOUND registry).
      return NextResponse.json(
        { error: 'Verifikationen kunde inte hittas.' },
        { status: 404 }
      )
    }

    return NextResponse.json({ data: await withAllLines(supabase, data) })
  },
)

export const DELETE = withRouteContext<{ params: Promise<{ id: string }> }>(
  'bookkeeping.journal_entry.delete',
  async (request, { supabase, companyId, user, log, requestId }, { params }) => {
    const { id } = await params

  // The status the person confirmed the delete for (the verifikat page sends
  // the one it shows). Given, the delete runs only while the verifikat still
  // has it, checked under a row lock in the same transaction
  // (delete_voucher_if_status): a draft posted meanwhile is not deleted on a
  // confirmation that called it a draft. Absent, the delete is as before.
  const expectedStatus = new URL(request.url).searchParams.get('expected_status')
  if (expectedStatus !== null && expectedStatus !== 'draft' && expectedStatus !== 'posted') {
    return errorResponseFromCode('VALIDATION_ERROR', log, {
      requestId,
      details: { field: 'expected_status', allowed: ['draft', 'posted'] },
    })
  }

  // Registers that hang on a verifikat live outside the GL, and their FKs are
  // ON DELETE SET NULL: without a revert they keep asserting a verifikat that
  // is gone. Who reverts what:
  //   - utlägg, supplier payment rows and the supplier invoice's paid state:
  //     delete_last_voucher itself (migration 20260920190000), in the same
  //     transaction as the delete, found by FK. It REFUSES the delete while an
  //     utlägg carries payout state, which a step running after the RPC never
  //     could. Nothing in this route may touch those registers afterwards: a
  //     second revert of a part payment wipes the payment that should stand.
  //   - customer invoice payments: the TS sync below. Their remaining_amount
  //     is the ROT/RUT customer share defined once in
  //     lib/bookkeeping/customer-share.ts, which is not duplicated into SQL.
  //
  // This read and the linked documents' read below stop the delete when they
  // fail: read as nothing, the delete would go ahead without the payment sync
  // or the document re-anchoring that hang on them.
  const { data: entryBefore, error: entryBeforeError } = await supabase
    .from('journal_entries')
    .select('id, status, source_type, source_id, import_batch_id, reverses_id')
    .eq('id', id)
    .eq('company_id', companyId)
    .maybeSingle()
  if (entryBeforeError) return errorResponse(dbError(entryBeforeError, 'Journal entry'), log, { requestId })

  // An SIE-imported verifikat, or the storno of an undone SIE import, is
  // never deletable: the database refuses it (retain_sie_batch_entry,
  // retain_sie_undo_reversal). Refuse here, before anything is read or
  // reverted, with a typed 409 that names the way out (PH 212, crm#1438).
  const sieBlock = entryBefore ? await readSieDeleteBlock(supabase, companyId, entryBefore) : null
  if (sieBlock) {
    return errorResponseFromCode(SIE_DELETE_BLOCK_CODE[sieBlock], log, {
      requestId,
      details: { entry_id: id },
    })
  }

  // A posted payment verifikat no payment row names, on an invoice that came
  // from another system with a paid amount no row records: what it put on the
  // invoice cannot be told from the migrated payment, so neither the sync
  // below nor delete_last_voucher can take back the right amount. Refused
  // before anything is deleted, with the storno's own check and answer
  // (assertPaymentStornoTakesBackItsOwn): linked to the invoice first, the
  // verifikat has a row, and both take back exactly that. A read that fails
  // stops the delete too.
  if (entryBefore?.status === 'posted') {
    try {
      await assertPaymentStornoTakesBackItsOwn(supabase, companyId, entryBefore)
    } catch (refusal) {
      return errorResponse(refusal, log, { requestId })
    }
  }

  const customerPaymentEntry =
    entryBefore && isCustomerPaymentSourceType(entryBefore.source_type) ? entryBefore : null

  // The payment rows and bank rows are read now, while the entry exists: their
  // journal_entry_id FKs are ON DELETE SET NULL, so after the RPC they can no
  // longer be found by entry id, and the sync would leave the payment row in
  // the invoice's history and revert the whole paid_amount instead of this
  // payment's share.
  const paymentLinks = customerPaymentEntry
    ? await loadPaymentEntryLinks(supabase, companyId, customerPaymentEntry)
    : null

  // delete_last_voucher clears journal_entry_id on every document hanging on
  // the voucher (the FK is ON DELETE RESTRICT, so it has no choice). Capture
  // them first: a document that is a supplier invoice's retained source
  // document must be re-anchored to another posted verifikat of that invoice
  // afterwards, or the invoice's remaining verifikat is left showing the PDF
  // while every missing-underlag surface (which requires an anchored doc)
  // keeps warning "Underlag saknas" with no way for the user to resolve it.
  const { data: linkedDocs, error: linkedDocsError } = await supabase
    .from('document_attachments')
    .select('id')
    .eq('company_id', companyId)
    .eq('journal_entry_id', id)
  if (linkedDocsError) return errorResponse(dbError(linkedDocsError, 'Linked documents'), log, { requestId })

  const { data, error } = expectedStatus
    ? await supabase.rpc('delete_voucher_if_status', {
        p_company_id: companyId,
        p_entry_id: id,
        p_expected_status: expectedStatus,
      })
    : await supabase.rpc('delete_last_voucher', {
        p_company_id: companyId,
        p_entry_id: id,
      })

  if (error) {
    // The same refusals raised by the triggers themselves (the state changed
    // since the read above): an expected answer, not a failure.
    const raisedBlock = sieDeleteBlockFromDbError(error)
    if (raisedBlock) {
      return errorResponseFromCode(SIE_DELETE_BLOCK_CODE[raisedBlock], log, {
        requestId,
        details: { entry_id: id },
      })
    }
    // No longer in the status the delete was confirmed for: nothing deleted.
    if (error.code === 'PT409' && conflictCode(error.message) === 'JOURNAL_ENTRY_STATUS_CHANGED') {
      return errorResponseFromCode('JOURNAL_ENTRY_STATUS_CHANGED', log, {
        requestId,
        details: { entry_id: id, expected_status: expectedStatus, status: error.details ?? null },
      })
    }
    // The verifikat a K3 transition was booked with: the RPC refuses it by
    // its registered name (PT409, conflictCode), and a storno undoes it.
    if (error.code === 'PT409' && conflictCode(error.message) === 'JOURNAL_ENTRY_DELETE_K3_TRANSITION') {
      return errorResponseFromCode('JOURNAL_ENTRY_DELETE_K3_TRANSITION', log, {
        requestId,
        details: { entry_id: id },
      })
    }
    // The storno of a payout of utlägg whose claims are unpaid again
    // (expense_payout_verifikat_restored): the payout is booked again instead.
    if (error.code === 'PT409' && conflictCode(error.message) === 'JOURNAL_ENTRY_DELETE_EXPENSE_PAYOUT_STORNO') {
      return errorResponseFromCode('JOURNAL_ENTRY_DELETE_EXPENSE_PAYOUT_STORNO', log, {
        requestId,
        details: { entry_id: id },
      })
    }
    // A card expense's verifikat (spend_item_entry_delete_refusal): the one
    // it is linked to, corrected by storno, or a storno that released it,
    // which stays. Refused by its registered name, answered as a 409.
    const spendBlock = error.code === 'PT409' ? spendItemDeleteBlockOf(conflictCode(error.message)) : null
    if (spendBlock) {
      return errorResponseFromCode(SPEND_ITEM_DELETE_BLOCK_CODE[spendBlock], log, {
        requestId,
        details: { entry_id: id },
      })
    }
    // A register still points at the verifikat (a periodisering, an asset or
    // a payroll run): its foreign key refuses the delete on purpose, and the
    // mapped sentence names the register's own way back.
    if (foreignKeyRefusal(error)?.code === 'JOURNAL_ENTRY_DELETE_BLOCKED_BY_REGISTER') {
      return errorResponse(error, log, { requestId, details: { entry_id: id } })
    }
    logger.error('delete_last_voucher failed', { entryId: id, error })
    return NextResponse.json(
      { error: getErrorMessage(error, { context: 'journal_entry', statusCode: 400 }) },
      { status: 400 }
    )
  }

  if (customerPaymentEntry) {
    try {
      await syncInvoiceStatusFromPaymentEntry(supabase, companyId, customerPaymentEntry, paymentLinks)
    } catch (syncError) {
      logger.warn('payment status sync failed after delete', { entryId: id, error: syncError })
    }
  }

  // A deleted storno posted a supplier invoice's registration again: the
  // periodiseringar the storno ended are planned again with it.
  if (entryBefore?.status === 'posted' && entryBefore.reverses_id) {
    const planned = await planAgainAfterStornoDeleted(supabase, companyId, user.id, entryBefore.reverses_id)
    if (planned.failed > 0 || (planned.releasesFailed ?? 0) > 0) {
      logger.error('periodisering not fully planned again after a storno was deleted', new Error('accrual plan not restored'), {
        entryId: id,
        ...planned,
      })
    }
  }

  const orphanedDocIds = ((linkedDocs ?? []) as { id: string }[]).map((doc) => doc.id)
  const reanchored = await reanchorOrphanedSupplierInvoiceDocuments(
    supabase,
    companyId,
    orphanedDocIds,
  )
  if (reanchored > 0) {
    logger.info('re-anchored supplier invoice documents after voucher delete', {
      entryId: id,
      count: reanchored,
    })
  }

  await eventBus.emit({
    type: 'journal_entry.deleted',
    payload: {
      entryId: id,
      voucherSeries: data.voucher_series,
      voucherNumber: data.voucher_number,
      userId: user.id,
      companyId,
    },
  })

  return NextResponse.json({ data })
  },
  { requireWrite: true },
)

/**
 * PATCH: edit a DRAFT verifikat in place (header + lines). Only drafts are
 * editable; updateDraftEntry rejects committed entries with a 409, and the DB
 * immutability trigger is the backstop. Rules in
 * lib/core/bookkeeping/journal-entry-edits.ts, shared with the v1 operation
 * journal-entries.update-draft.
 */
export const PATCH = withRouteContext<{ params: Promise<{ id: string }> }>(
  'bookkeeping.journal_entry.update',
  async (request, { supabase, companyId, user, log, requestId }, { params }) => {
    const { id } = await params
    const validation = await validateBody(request, CreateJournalEntrySchema)
    if (!validation.success) return validation.response

    const outcome = await updateDraftJournalEntry(
      { supabase, companyId, userId: user.id, log },
      id,
      validation.data,
    )
    if (!outcome.ok) {
      // Typed bookkeeping errors keep the envelope this route has always
      // answered (the entry form reads its details).
      const typed = outcome.error ? bookkeepingErrorResponse(outcome.error) : null
      return typed ?? sessionFailureResponse(outcome, log, requestId)
    }
    if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
    return NextResponse.json({ data: outcome.data })
  },
  { requireWrite: true },
)
