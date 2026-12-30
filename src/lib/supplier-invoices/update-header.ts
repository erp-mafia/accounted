/**
 * Change the header of a supplier invoice: its number, dates, payment
 * reference, notes and the "dras automatiskt" mark. Never an amount, an
 * account or a line. One implementation behind the dashboard route
 * (PUT /api/supplier-invoices/[id]), the v1 PATCH and the MCP tool
 * (operation supplier-invoices.update), so every door applies the same rules:
 *
 *   - only an unsettled invoice (registered, approved, overdue): a paid,
 *     credited or reversed one is corrected with a credit note or a storno;
 *   - an issued self-billing invoice keeps its number and date (crm#1367);
 *   - invoice_date and supplier_invoice_number are on the posted registration
 *     verifikat (entry_date and description). Once that entry exists they are
 *     refused here: changing them is a rättelse of the verifikat, through the
 *     sanctioned paths, never a silent edit of the invoice row (#1230). This
 *     function never writes a journal entry or a journal line;
 *   - the overdue label follows the due date the update lands on, in both
 *     directions, instead of waiting for the daily check (#1206);
 *   - the write is a compare-and-swap on what the checks read, so a payment,
 *     an attest or a registration entry that lands in between loses nothing:
 *     the update matches no row and the caller is told why;
 *   - an invoice without underlag takes one (document_id) afterwards, the
 *     document of an open inbox item, claimed before the write, and never in
 *     place of one it has: the rules are attach-underlag.ts, and its
 *     anchoring puts the file on the invoice's verifikat (at once, or when
 *     payment or Bokför posts it);
 *   - a new due date never moves an open bank payment of the invoice: the
 *     order keeps the day it was made with, and moving it is a cancel and a
 *     new payment. When the two days part, the answer warns with the order's
 *     day (SI_PAYMENT_DAY_NOT_MOVED), in the dry run and beside the write;
 *   - "dras automatiskt" (auto_debit) is turned on only where the detail
 *     page offers its checkbox (auto-debit.ts): never on a credit note, and
 *     never while a payment file or a bank payment carries the invoice, which
 *     would pay it a second time beside the supplier's own debit. A payment
 *     made between that check and the write is refused by the database under
 *     the invoice row's lock, and answered the same way;
 *   - a purchase under a VAT registration in another country keeps a date the
 *     registration covers, as when it was registered.
 *
 * A dry run reads and checks; it writes nothing (it is also the MCP staging
 * preview).
 */
import type { OperationContext, OperationOutcome, OperationWarning } from '@/lib/operations/types'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { BANK_PAYMENT_CHECK_FAILED_WARNING } from '@/lib/payments/orders/bank-held-codes'
import {
  findChangedVerifikatFields,
  findLockedVerifikatFields,
  isUnsettledSupplierInvoiceStatus,
  resolveUnsettledStatus,
} from '@/lib/supplier-invoices/lifecycle'
import { loadOpenPaymentInstructions } from '@/lib/supplier-invoices/lifecycle-stages'
import { selfBilledLockedFields } from '@/lib/supplier-invoices/self-billing/edit-guard'
import { autoDebitBlock, autoDebitRefusedByDatabase } from '@/lib/supplier-invoices/auto-debit'
import {
  afterSupplierInvoiceUnderlagAttached,
  checkSupplierInvoiceUnderlag,
  claimInboxItemForUnderlag,
  releaseInboxItemClaim,
} from '@/lib/supplier-invoices/attach-underlag'
import { paymentDayApartFromDueDate } from '@/lib/supplier-invoices/stages'
import { movedOutsideRegistration, movesVatDate } from '@/lib/supplier-invoices/vat-registration'
import type { RegistrationPurchase } from '@/lib/bookkeeping/registration-purchases'

type Failure = Extract<OperationOutcome<never>, { ok: false }>

/** An open bank payment of the invoice keeps its day while the due date moves. */
export const PAYMENT_DAY_NOT_MOVED_WARNING = 'SI_PAYMENT_DAY_NOT_MOVED'

/** The warning names the order, so a client can cancel it (POST /payment-orders/{id}/cancel). */
export interface PaymentDayWarning extends OperationWarning {
  payment_order_id: string
  requested_execution_date: string
}

/**
 * What the answer says when the due date moves to `dueDate`: the open bank
 * payment whose day is no longer the due date, or that the orders could not
 * be read. A failed read is said, never taken for "no payment", and it never
 * stops the change: the due date is the invoice's own.
 */
async function paymentDayWarnings(
  ctx: OperationContext,
  supplierInvoiceId: string,
  dueDate: string,
): Promise<OperationWarning[]> {
  let order
  try {
    const open = await loadOpenPaymentInstructions(ctx.supabase, ctx.companyId, [supplierInvoiceId])
    order = open.get(supplierInvoiceId)?.payment_order ?? null
  } catch (error) {
    ctx.log.warn('open payment read for a due date change failed', {
      supplierInvoiceId,
      error: error instanceof Error ? error.message : String(error),
    })
    return [
      {
        code: BANK_PAYMENT_CHECK_FAILED_WARNING,
        message_sv:
          'Det gick inte att kontrollera om fakturan har en betalning via banken. Titta under Betalningar att betalningsdagen stämmer med det nya förfallodatumet.',
        message_en:
          'Could not check whether the invoice has a bank payment. Look under Payments that the payment date matches the new due date.',
      },
    ]
  }
  const day = order ? paymentDayApartFromDueDate(order, dueDate) : null
  if (!order || !day) return []
  const warning: PaymentDayWarning = {
    code: PAYMENT_DAY_NOT_MOVED_WARNING,
    message_sv: `Fakturan har en betalning via banken med betalningsdag ${day}, och den flyttas inte med förfallodatumet. Ska den betalas på det nya datumet: avbryt den under Betalningar och gör en ny betalning.`,
    message_en: `The invoice has a bank payment with payment date ${day}, and it does not move with the due date. To pay on the new date: cancel it under Payments and make a new payment.`,
    payment_order_id: order.id,
    requested_execution_date: day,
  }
  return [warning]
}

/**
 * Why "dras automatiskt" cannot be turned on for this invoice, or null: the
 * rule the detail page's checkbox follows (auto-debit.ts), with the open
 * payments read here. A failed read of the payments refuses: it is never
 * taken for "no payment".
 */
async function autoDebitRefusal(
  ctx: OperationContext,
  supplierInvoiceId: string,
  row: SupplierInvoiceHeaderRow,
): Promise<Failure | null> {
  if (autoDebitBlock(row, null) === 'credit_note') {
    return { ok: false, code: 'SI_AUTO_DEBIT_CREDIT_NOTE' }
  }
  // The payments come back under the stored id, which Postgres prints in
  // lower case; a door may pass the same uuid in upper case.
  const key = supplierInvoiceId.toLowerCase()
  let open
  try {
    open = (await loadOpenPaymentInstructions(ctx.supabase, ctx.companyId, [key])).get(key)
  } catch (error) {
    ctx.log.warn('open payment read for an auto_debit change failed', {
      supplierInvoiceId,
      error: error instanceof Error ? error.message : String(error),
    })
    return { ok: false, code: 'UNKNOWN_ERROR', error }
  }
  const block = autoDebitBlock(row, open)
  if (block === 'bank_payment' && open?.payment_order) {
    return {
      ok: false,
      code: 'SI_AUTO_DEBIT_PAYMENT_UNDER_WAY',
      details: { reason: 'bank_payment', payment_order_id: open.payment_order.id },
    }
  }
  if (block === 'payment_file' && open?.batch) {
    return {
      ok: false,
      code: 'SI_AUTO_DEBIT_PAYMENT_UNDER_WAY',
      details: { reason: 'payment_file', batch_id: open.batch.id },
    }
  }
  if (block === 'payment_provider' && open?.provider_handoff) {
    return {
      ok: false,
      code: 'SI_AUTO_DEBIT_PAYMENT_UNDER_WAY',
      details: { reason: 'payment_provider', handoff_id: open.provider_handoff.id },
    }
  }
  return null
}

/** The header fields an update may carry; an absent key is left as it is. */
export interface SupplierInvoiceHeaderPatch {
  supplier_invoice_number?: string
  invoice_date?: string
  due_date?: string
  delivery_date?: string
  payment_reference?: string
  notes?: string
  auto_debit?: boolean
  /** The invoice's underlag, while it has none (attach-underlag.ts). */
  document_id?: string
}

/** What the rules read off the stored invoice. `columns` must include them. */
export type SupplierInvoiceHeaderRow = Record<string, unknown> & {
  status: string
  due_date: string
  remaining_amount: number
  total: number
  is_credit_note: boolean | null
  credited_invoice_id: string | null
  auto_debit: boolean | null
  is_self_billed: boolean | null
  approved_at: string | null
  invoice_date: string | null
  supplier_invoice_number: string | null
  registration_journal_entry_id: string | null
  /** Read when the update attaches an underlag; a projection without it reads as none. */
  document_id?: string | null
  /** The registration abroad the purchase is under, and what dates its VAT. */
  vat_registration_id: string | null
  registration_purchase: RegistrationPurchase | null
  delivery_date: string | null
}

export interface UpdateSupplierInvoiceHeaderOptions {
  dryRun?: boolean
  /**
   * The projection read and answered. Defaults to the whole row (the
   * dashboard); a door with a public contract passes its own. It must hold
   * every column of SupplierInvoiceHeaderRow.
   */
  columns?: string
  /**
   * A door's own, narrower admission, asked of the stored row before the
   * shared rules: the v1 PATCH takes only a registered invoice and holds a
   * register-only key to what it could have registered. It can refuse more
   * than the shared rules, never less.
   */
  doorGate?: (existing: SupplierInvoiceHeaderRow) => Failure | null
  /**
   * Leave the stored status label alone instead of re-deriving it from the
   * due date. Only for the v1 PATCH, whose contract is "registered in,
   * registered out": the daily check moves the label there.
   */
  keepStatus?: boolean
}

export async function updateSupplierInvoiceHeader(
  ctx: OperationContext,
  supplierInvoiceId: string,
  patch: SupplierInvoiceHeaderPatch,
  options: UpdateSupplierInvoiceHeaderOptions = {},
): Promise<OperationOutcome<Record<string, unknown>>> {
  const { supabase, companyId, log } = ctx
  const columns = options.columns ?? '*'

  const update: Record<string, unknown> = Object.fromEntries(
    Object.entries(patch).filter(([, value]) => value !== undefined),
  )
  if (Object.keys(update).length === 0) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      details: { field: 'body', message: 'At least one field must be supplied for update.' },
    }
  }

  const { data: existing, error: readError } = await supabase
    .from('supplier_invoices')
    .select(columns)
    .eq('id', supplierInvoiceId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (readError) return { ok: false, code: 'UNKNOWN_ERROR', error: readError }
  if (!existing) return { ok: false, code: 'SI_NOT_FOUND' }
  const row = existing as unknown as SupplierInvoiceHeaderRow

  const refusedByDoor = options.doorGate?.(row)
  if (refusedByDoor) return refusedByDoor

  // 'overdue' is editable: the daily check flips an aging invoice there, and
  // extending the due date is how it gets back (#1206).
  if (!isUnsettledSupplierInvoiceStatus(row.status)) {
    return { ok: false, code: 'SI_EDIT_INVALID_STATUS', details: { currentStatus: row.status } }
  }

  const selfBilledFields = selfBilledLockedFields(patch, row)
  if (selfBilledFields.length > 0) {
    return { ok: false, code: 'SI_SELF_BILL_IMMUTABLE', details: { fields: selfBilledFields } }
  }

  // Resending the stored value is accepted (a form that puts every field
  // back); only a value that differs from the posted verifikat is refused.
  const lockedFields = findLockedVerifikatFields(update, row)
  if (lockedFields.length > 0) {
    return {
      ok: false,
      code: 'SI_EDIT_VERIFIKAT_LOCKED',
      details: { fields: lockedFields, journal_entry_id: row.registration_journal_entry_id },
    }
  }

  // A purchase under a VAT registration abroad stays inside its dates, and a
  // booked one on the day its verifikat reports the VAT.
  const redated = row.vat_registration_id && row.invoice_date && (patch.invoice_date || patch.delivery_date)
    ? { ...row, vat_registration_id: row.vat_registration_id, invoice_date: row.invoice_date }
    : null
  const movesVat = redated !== null && movesVatDate(redated, patch)
  if (redated && movesVat) {
    if (row.registration_journal_entry_id) {
      return {
        ok: false,
        code: 'SI_EDIT_VERIFIKAT_LOCKED',
        details: { fields: ['delivery_date'], journal_entry_id: row.registration_journal_entry_id },
        messageSv: 'Leveransdatumet avgör vilken dag momsen på varorna redovisas, och fakturan är redan bokförd på den dagen. Rätta verifikatet (rättelse i öppen period, annars storno och ny bokföring) eller kreditera fakturan.',
        messageEn: 'The delivery date decides the day the VAT on the goods is reported, and the invoice is already booked on that day. Correct the entry instead (inline rättelse in an open period, otherwise storno and re-book), or credit the invoice.',
      }
    }
    try {
      const outside = await movedOutsideRegistration(supabase, companyId, redated, patch)
      if (outside) return outside
    } catch (error) {
      return { ok: false, code: 'UNKNOWN_ERROR', error }
    }
  }

  // Turning "dras automatiskt" on. Sending back a mark already set, or taking
  // it off, is never refused.
  if (update.auto_debit === true && row.auto_debit !== true) {
    const refused = await autoDebitRefusal(ctx, supplierInvoiceId, row)
    if (refused) return refused
  }

  // An underlag attached afterwards (attach-underlag.ts): only to an invoice
  // without one, never in place of it, and only the document of an open
  // inbox item. Resending the attached document is accepted.
  const storedDocumentId = (row.document_id as string | null | undefined) ?? null
  const attachesDocument = typeof update.document_id === 'string' && update.document_id !== storedDocumentId
  let underlagInboxItemId: string | null = null
  if (attachesDocument) {
    if (storedDocumentId) {
      return { ok: false, code: 'SI_UNDERLAG_ALREADY_ATTACHED', details: { document_id: storedDocumentId } }
    }
    // A self-billing invoice's document is the one the app made from it.
    if (row.is_self_billed) {
      return { ok: false, code: 'SI_SELF_BILL_IMMUTABLE', details: { fields: ['document_id'] } }
    }
    const available = await checkSupplierInvoiceUnderlag(supabase, companyId, supplierInvoiceId, update.document_id as string)
    if (!available.ok) return available
    underlagInboxItemId = available.inboxItemId
  }

  const restingStatus = options.keepStatus
    ? row.status
    : resolveUnsettledStatus(
        {
          due_date: (update.due_date as string | undefined) ?? row.due_date,
          remaining_amount: row.remaining_amount,
          is_credit_note: row.is_credit_note,
          approved_at: row.approved_at,
        },
        todayIsoStockholm(),
      )
  const rewritesStatus = restingStatus !== row.status
  const write = rewritesStatus ? { ...update, status: restingStatus } : update

  const newDueDate = typeof update.due_date === 'string' && update.due_date !== row.due_date ? update.due_date : null
  const warnings = newDueDate ? await paymentDayWarnings(ctx, supplierInvoiceId, newDueDate) : []

  if (options.dryRun) {
    const changed = Object.keys(update).filter((key) => (row[key] ?? null) !== (update[key] ?? null))
    return {
      ok: true,
      dryRun: true,
      preview: {
        ...row,
        ...write,
        changes: Object.fromEntries(changed.map((key) => [key, { from: row[key] ?? null, to: update[key] }])),
        ...(warnings.length > 0 ? { warnings } : {}),
      },
    }
  }

  // The inbox item is claimed before the invoice is written: of two doors
  // taking the same document, one wins and the other is refused here.
  if (underlagInboxItemId) {
    const claim = await claimInboxItemForUnderlag(
      supabase,
      companyId,
      supplierInvoiceId,
      update.document_id as string,
      underlagInboxItemId,
    )
    if (!claim.ok) return claim
  }
  /** A write that did not attach gives the claimed item back. */
  const releaseClaim = async () => {
    if (underlagInboxItemId) await releaseInboxItemClaim(supabase, companyId, supplierInvoiceId, underlagInboxItemId, log)
  }

  // The status gate read a row a moment ago: the write holds only while the
  // invoice is still in that status, so a payment or credit that landed in
  // between is never edited underneath.
  let query = supabase
    .from('supplier_invoices')
    .update(write)
    .eq('id', supplierInvoiceId)
    .eq('company_id', companyId)
    .eq('status', row.status)

  if (attachesDocument) {
    // Never in place of an underlag attached meanwhile.
    query = query.is('document_id', null)
  }

  if (update.auto_debit !== undefined) {
    // The payment check and a door's scope check (the v1 PATCH lets a
    // register-only key send back the stored mark) read the mark a moment
    // ago: the write holds only while it is still that value, so a change
    // made in between is never overwritten. The column is NOT NULL DEFAULT
    // false, as the v1 scope check reads it.
    query = query.eq('auto_debit', row.auto_debit ?? false)
  }

  if (findChangedVerifikatFields(update, row).length > 0) {
    // The lock check read a row that was still unbooked. A registration entry
    // posted between that read and this write must lose the race instead of
    // ending up disagreeing with the invoice it was built from.
    query = query.is('registration_journal_entry_id', null)
  }

  if (redated) {
    // The two dates were judged together: an edit of the other one, or a
    // booking, in between loses the race.
    query = query.eq('invoice_date', redated.invoice_date)
    query = row.delivery_date ? query.eq('delivery_date', row.delivery_date) : query.is('delivery_date', null)
    if (movesVat) query = query.is('registration_journal_entry_id', null)
  }

  if (rewritesStatus) {
    // The new label is derived from the due date and the attest read above:
    // pin them too, so it never overwrites a concurrent flip or approval with
    // a status computed from what those changed.
    query = query.eq('due_date', row.due_date)
    query = row.approved_at ? query.eq('approved_at', row.approved_at) : query.is('approved_at', null)
  }

  const { data, error } = await query.select(columns).maybeSingle()
  if (error) {
    await releaseClaim()
    // A payment that landed after the check above: the database refuses the
    // mark under the invoice row's lock, and the answer is the rule's own.
    const carried = autoDebitRefusedByDatabase(error)
    if (carried) return { ok: false, code: 'SI_AUTO_DEBIT_PAYMENT_UNDER_WAY', details: carried }
    log.error('supplier invoice header update failed', error as unknown as Error, { supplierInvoiceId })
    return { ok: false, code: 'UNKNOWN_ERROR', error }
  }
  if (data) {
    if (underlagInboxItemId) {
      await afterSupplierInvoiceUnderlagAttached(supabase, companyId, supplierInvoiceId, underlagInboxItemId)
    }
    return { ok: true, data: data as unknown as Record<string, unknown>, ...(warnings.length > 0 ? { warnings } : {}) }
  }
  await releaseClaim()

  // No row matched: re-read, so the caller gets the reason that applies.
  // read-error-ignored: picks only which refusal to give; the update already matched no row, and unread it answers SI_EDIT_CONFLICT
  const { data: current } = await supabase
    .from('supplier_invoices')
    .select('status, registration_journal_entry_id, invoice_date, supplier_invoice_number, document_id')
    .eq('id', supplierInvoiceId)
    .eq('company_id', companyId)
    .maybeSingle()
  const now = current as Pick<
    SupplierInvoiceHeaderRow,
    'registration_journal_entry_id' | 'invoice_date' | 'supplier_invoice_number' | 'document_id'
  > | null
  if (now && attachesDocument && now.document_id && now.document_id !== update.document_id) {
    return { ok: false, code: 'SI_UNDERLAG_ALREADY_ATTACHED', details: { document_id: now.document_id, reason: 'race' } }
  }
  const nowLocked = now ? findLockedVerifikatFields(update, now) : []
  if (now && nowLocked.length > 0) {
    return {
      ok: false,
      code: 'SI_EDIT_VERIFIKAT_LOCKED',
      details: { fields: nowLocked, journal_entry_id: now.registration_journal_entry_id, reason: 'race' },
    }
  }
  return {
    ok: false,
    code: 'SI_EDIT_CONFLICT',
    details: { expectedStatus: row.status, expectedDueDate: row.due_date, reason: 'race' },
  }
}
