/**
 * Supplier-invoice actions outside create/approve/book/credit: delete an
 * unbooked invoice, undo a credit, change the header (numbers, dates,
 * reference, notes), move one line to another account (inline rättelse of the
 * registration verifikat), change the supplier of an unpaid, unattested
 * invoice (the verifikat's text corrected inline), mark the invoice as paid,
 * set a credit off against the supplier's open invoices, and the "inlagd i
 * banken" mark. Rules live in lib/supplier-invoices/manage.ts,
 * lib/supplier-invoices/update-header.ts, lib/supplier-invoices/item-account.ts,
 * lib/supplier-invoices/change-supplier.ts,
 * lib/invoices/mark-supplier-invoice-paid.ts and
 * lib/invoices/supplier-credit-setoff/book.ts, shared with the dashboard
 * routes under /api/supplier-invoices/[id].
 *
 * MCP: delete, uncredit, the header change, the line move, the supplier
 * change, the payment and the set-off stage for approval. The header change
 * and the payment have no v1 binding of their own: the hand-written
 * PATCH /supplier-invoices/{id} and POST /supplier-invoices/{id}/mark-paid are
 * their v1 doors (each keeps its own public contract) and call the same
 * services. The set-off has no v1 door yet. The bank mark is v1 only: it books
 * nothing, and an agent that paid an invoice records the payment instead
 * (mark-paid or the bank match).
 */
import { z } from 'zod'
import type { SupplierInvoice } from '@/types'
import { SE_AKTIEBOLAG } from '@/lib/company/forms/se-aktiebolag'
import { accountNumberSchema, isoDateSchema } from '@/lib/invariants/zod'
import {
  deleteSupplierInvoice,
  setSupplierInvoiceBankEntered,
  uncreditSupplierInvoice,
} from '@/lib/supplier-invoices/manage'
import { moveSupplierInvoiceItemAccount } from '@/lib/supplier-invoices/item-account'
import { changeSupplierInvoiceSupplier } from '@/lib/supplier-invoices/change-supplier'
import { updateSupplierInvoiceHeader } from '@/lib/supplier-invoices/update-header'
import { MarkSupplierInvoicePaidSchema, UpdateSupplierInvoiceSchema } from '@/lib/api/schemas'
import { markSupplierInvoicePaid } from '@/lib/invoices/mark-supplier-invoice-paid'
import { supplierSettlementInput } from '@/lib/invoices/settle-supplier-payment'
import { bookCreditSetoff, previewCreditSetoff } from '@/lib/invoices/supplier-credit-setoff/book'
import { supplierInvoiceReference } from '@/lib/bookkeeping/supplier-invoice-description'
import { loadAttestBlockedInvoiceIds } from '@/lib/supplier-invoices/attest-policy-read'
import { canApproveSupplierInvoice } from '@/lib/supplier-invoices/lifecycle'
import { opensFiscalYearPitfall } from './fiscal-year-pitfall'
import { previewWarningsNote } from './preview-warnings-note'
import { defineOperation, type OperationContext, type OperationWarning } from './types'
import { stagedTitle, mapTitleText } from '@/lib/pending-operations/staged-title'

const META = { request_id: 'req_…', api_version: '2026-05-12' }

const SUPPLIER_INVOICE_ID = z.string().uuid().describe('The supplier invoice id, from GET /supplier-invoices.')

const SupplierInvoiceState = z.object({
  supplier_invoice_id: z.string().uuid(),
  arrival_number: z.number().nullable(),
  supplier_invoice_number: z.string().nullable(),
  status: z.string(),
  invoice_date: z.string(),
  due_date: z.string().nullable(),
  currency: z.string(),
  total: z.number(),
  remaining_amount: z.number().nullable(),
  registration_journal_entry_id: z.string().uuid().nullable(),
})

function toState(row: SupplierInvoice): z.infer<typeof SupplierInvoiceState> {
  return {
    supplier_invoice_id: row.id,
    arrival_number: row.arrival_number ?? null,
    supplier_invoice_number: row.supplier_invoice_number ?? null,
    status: row.status,
    invoice_date: row.invoice_date,
    due_date: row.due_date ?? null,
    currency: row.currency,
    total: row.total,
    remaining_amount: row.remaining_amount ?? null,
    registration_journal_entry_id: row.registration_journal_entry_id ?? null,
  }
}

/** What a staged title names a supplier invoice by: its own number, else its arrival number. */
function supplierInvoiceTitleNumber(preview: Record<string, unknown> | undefined) {
  return (
    preview?.supplier_invoice_number ??
    (preview?.arrival_number != null ? stagedTitle('supplier_invoice_arrival')`ankomst ${String(preview.arrival_number)}` : '')
  )
}

// ---------------------------------------------------------------------------
// supplier-invoices.delete
// ---------------------------------------------------------------------------

export const supplierInvoicesDelete = defineOperation({
  id: 'supplier-invoices.delete',
  kind: 'write',
  scope: 'suppliers:write',
  risk: 'medium',
  reversible: false,
  docs: {
    summary: 'Delete an unbooked, unpaid supplier invoice (no verifikat, no payment).',
    description:
      'Removes a supplier invoice that never reached the books: status registered, approved or overdue, no registration verifikat, no payment, no accrual schedule, no year-end carry or set-off and no payment-batch row. Its lines go with it. A booked invoice is never deleted: withdraw it with a credit note (POST /supplier-invoices/{id}/credit), which keeps both verifikat in the audit trail (BFL 5 kap 5 §). Idempotent. Dry-runnable.',
    useWhen:
      'A supplier invoice was registered by mistake (a duplicate, the wrong company, a quote) under defer_invoice_booking or kontantmetoden, so no verifikat exists yet.',
    doNotUseFor:
      'Booked invoices (credit them), credit notes (undo the credit on the original: POST /supplier-invoices/{id}/uncredit) or discarding an inbox item (DELETE /inbox-items/{id}).',
    pitfalls: [
      'An invoice with a registration verifikat, a payment, an accrual schedule, a kontantmetod year-end carry or a set-off (also after their storno) answers 400 SI_DELETE_HAS_BOOKING with details.reason (registration_journal_entry, payments, accrual_schedule, kontantmetod_carry, setoff).',
      'A credit note answers 400 SI_DELETE_CREDIT_NOTE; paid, partially paid or credited invoices answer 400 SI_DELETE_INVALID_STATUS.',
      'An invoice in a payment batch (even a cancelled one) answers 409 SI_DELETE_IN_PAYMENT_BATCH: the batch rows document the payment instruction.',
      'An invoice that bank matching ever suggested or linked a bank transaction for answers 409 SI_DELETE_HAS_MATCH_HISTORY: the payment match log is append-only and keeps its reference.',
      'The ankomstnummer the invoice held is not reused.',
    ],
    example: {
      response: { data: { supplier_invoice_id: '3b4c…', deleted: true }, meta: META },
    },
  },
  input: z.object({ supplier_invoice_id: SUPPLIER_INVOICE_ID }),
  output: z.object({ supplier_invoice_id: z.string().uuid(), deleted: z.literal(true) }),
  errorCodes: [
    'SI_NOT_FOUND',
    'SI_DELETE_CREDIT_NOTE',
    'SI_DELETE_INVALID_STATUS',
    'SI_DELETE_HAS_BOOKING',
    'SI_DELETE_IN_PAYMENT_BATCH',
    'SI_DELETE_HAS_MATCH_HISTORY',
  ],
  http: {
    method: 'DELETE',
    path: '/api/v1/companies/:companyId/supplier-invoices/:id',
    pathParams: { id: 'supplier_invoice_id' },
  },
  mcp: {
    name: 'gnubok_delete_supplier_invoice',
    title: 'Delete Supplier Invoice',
    description:
      'Stage deleting an unbooked, unpaid supplier invoice (no verifikat, payment, accrual or payment batch). Refused for credit notes and anything booked: credit a booked invoice instead.',
    keywords: ['ta bort leverantörsfaktura', 'radera leverantörsfaktura', 'felregistrerad leverantörsfaktura', 'dubblett leverantörsfaktura'],
    stage: { pendingType: 'delete_supplier_invoice', title: () => stagedTitle('delete_supplier_invoice')`Ta bort leverantörsfaktura` },
  },
  run: (ctx, { supplier_invoice_id }, { dryRun }) => deleteSupplierInvoice(ctx, supplier_invoice_id, { dryRun }),
})

// ---------------------------------------------------------------------------
// supplier-invoices.uncredit
// ---------------------------------------------------------------------------

export const supplierInvoicesUncredit = defineOperation({
  id: 'supplier-invoices.uncredit',
  kind: 'write',
  scope: 'suppliers:write',
  risk: 'high',
  reversible: false,
  docs: {
    summary: 'Undo the credit of a supplier invoice ("Ångra kreditering"): storno the credit note\'s verifikat and restore the invoice.',
    description:
      'For an original supplier invoice with status credited: posts a storno cancelling the live credit note\'s verifikat (dated on that verifikat\'s date, never an edit or delete), marks the credit note reversed (the row is kept for the archive and the ankomstnummer series), and restores the original\'s status and remaining amount from its payments (paid, partially_paid, overdue, approved when it was attested, else registered, where it waits for attest again). The periodiseringar the credit ended are planned again from the lines of the invoice, the months that have begun booked at once; what could not be planned or booked comes back in warnings. The invoice can be credited again afterwards. An original that is not credited is an idempotent no-op (changed=false); a credit note\'s own id is refused. Dry-runnable: the preview names the storno and the restored status.',
    useWhen: 'A supplier invoice was credited by mistake and the credit should be taken back.',
    doNotUseFor:
      'Crediting an invoice (POST /supplier-invoices/{id}/credit), deleting an unbooked invoice (DELETE /supplier-invoices/{id}) or reversing an arbitrary verifikat.',
    pitfalls: [
      'Pass the ORIGINAL invoice id, not the credit note\'s: a credit note\'s id answers 400 SI_UNCREDIT_CREDIT_NOTE, on a dry run too. details.credited_invoice_id names its original; when it is null the credit note is linked to none and its credit cannot be undone here, so ask the person instead of picking an original. A credit note whose details.credit_note_status is reversed is already undone.',
      'The credit\'s standing verifikat (the credit note\'s own, or the rättelse of it when it was corrected) must lie in an open, unlocked period: otherwise the dry run answers 400 PERIOD_LOCKED and the commit 409 TARGET_PERIOD_LOCKED or TARGET_PERIOD_CLOSED.',
      'Once the underlag the credit released is booked again (another live supplier invoice, or a posted verifikat holding a copy), the undo answers 409 SI_UNCREDIT_REGISTERED_AGAIN with details.supplier_invoice_id or details.journal_entry_id: undone, the credit would book the purchase twice.',
      'A credit verifikat already reversed by hand is fine: the row cleanup still runs and reversal_entry_id is null.',
    ],
    example: {
      response: {
        data: {
          supplier_invoice: {
            supplier_invoice_id: '3b4c…',
            arrival_number: 118,
            supplier_invoice_number: '55012',
            status: 'approved',
            invoice_date: '2026-09-03',
            due_date: '2026-10-03',
            currency: 'SEK',
            total: 6250,
            remaining_amount: 6250,
            registration_journal_entry_id: '6d7e…',
          },
          reversal_entry_id: '9a8b…',
          reversed_credit_note_id: '5c6d…',
          changed: true,
        },
        meta: META,
      },
    },
  },
  input: z.object({ supplier_invoice_id: SUPPLIER_INVOICE_ID.describe('The ORIGINAL (credited) supplier invoice id, not the credit note.') }),
  output: z.object({
    supplier_invoice: SupplierInvoiceState,
    reversal_entry_id: z.string().uuid().nullable().describe('The storno verifikat, when the credit note had a posted one.'),
    reversed_credit_note_id: z.string().uuid().nullable(),
    changed: z.boolean().describe('False when the invoice was not credited (nothing done).'),
  }),
  errorCodes: [
    'SI_NOT_FOUND',
    'SI_UNCREDIT_CREDIT_NOTE',
    'SI_UNCREDIT_REGISTERED_AGAIN',
    'PERIOD_LOCKED',
    'TARGET_PERIOD_LOCKED',
    'TARGET_PERIOD_CLOSED',
    'SI_UNCREDIT_FAILED',
  ],
  http: {
    method: 'POST',
    path: '/api/v1/companies/:companyId/supplier-invoices/:id/uncredit',
    pathParams: { id: 'supplier_invoice_id' },
  },
  mcp: {
    name: 'gnubok_uncredit_supplier_invoice',
    title: 'Uncredit Supplier Invoice',
    description:
      'Stage undoing a supplier invoice credit: a storno cancels the credit note\'s verifikat, the credit note is kept as reversed and the original is restored from its payments. Pass the original invoice id; a credit note\'s id is refused. No-op when the original is not credited.',
    keywords: ['ångra kreditering', 'ångra kreditfaktura', 'återställ leverantörsfaktura', 'felaktig kreditering'],
    stage: { pendingType: 'uncredit_supplier_invoice', title: () => stagedTitle('uncredit_supplier_invoice')`Ångra kreditering av leverantörsfaktura` },
  },
  run: async (ctx, { supplier_invoice_id }, { dryRun }) => {
    const outcome = await uncreditSupplierInvoice(ctx, supplier_invoice_id, { dryRun })
    if (!outcome.ok || outcome.dryRun) return outcome
    return {
      ok: true,
      data: {
        supplier_invoice: toState(outcome.data.supplier_invoice),
        reversal_entry_id: outcome.data.reversal_entry_id,
        reversed_credit_note_id: outcome.data.reversed_credit_note_id,
        changed: outcome.data.changed,
      },
      ...(outcome.warnings ? { warnings: outcome.warnings } : {}),
    }
  },
})

// ---------------------------------------------------------------------------
// supplier-invoices.update
// ---------------------------------------------------------------------------

const HEADER = UpdateSupplierInvoiceSchema.shape

/** What the header change reads and answers: the header, and the columns its rules need. */
const HEADER_COLUMNS =
  'id, arrival_number, supplier_invoice_number, invoice_date, due_date, delivery_date, payment_reference, notes, status, currency, total, remaining_amount, registration_journal_entry_id, document_id, auto_debit, is_credit_note, credited_invoice_id, is_self_billed, approved_at, vat_registration_id, registration_purchase'

const SupplierInvoiceHeaderState = SupplierInvoiceState.extend({
  delivery_date: z.string().nullable(),
  payment_reference: z.string().nullable(),
  notes: z.string().nullable(),
  document_id: z.string().uuid().nullable(),
  auto_debit: z.boolean(),
})

/** The stored row under the qualified id, without the columns only the rules read. */
function toHeaderState(row: Record<string, unknown>): Record<string, unknown> {
  const {
    id,
    is_credit_note: _creditNote,
    credited_invoice_id: _credited,
    is_self_billed: _selfBilled,
    approved_at: _approvedAt,
    vat_registration_id: _registration,
    registration_purchase: _purchase,
    ...header
  } = row
  return { supplier_invoice_id: id, ...header }
}

export const supplierInvoicesUpdate = defineOperation({
  id: 'supplier-invoices.update',
  kind: 'write',
  scope: 'suppliers:write',
  // Medium although nothing is booked: the due date and the payment reference
  // decide when and with which reference the invoice is paid.
  risk: 'medium',
  reversible: true,
  docs: {
    summary:
      'Change the header of an unpaid supplier invoice: number, dates, payment reference, notes, the dras automatiskt mark, or attach its missing underlag.',
    description:
      'Changes the header of a supplier invoice that is still unsettled (registered, approved or overdue): due_date, delivery_date, payment_reference, notes, auto_debit, and, while no registration verifikat exists, invoice_date and supplier_invoice_number. auto_debit true marks the invoice as taken by the supplier itself (autogiro, an account or card debit; "Dras automatiskt" in the app): it leaves Att betala, payment files and bank payments, and is settled when the debit is matched to its bank or card row; false takes the mark off. It books nothing and records no payment. document_id attaches the underlag of an invoice that has none (registered or moved in without its file): the document_id of an open inbox item; the inbox item leaves the inbox, and the document goes on the invoice\'s verifikat at once when one is posted in an open period, else when the payment or the booking posts it. Never an amount, an account or a line, and never a journal entry: once the registration verifikat is posted, invoice_date and supplier_invoice_number are on it and are refused here. The overdue label follows the new due date at once. Dry-runnable: the preview answers the resulting header with `changes` (each changed field, from and to).',
    useWhen:
      'The due date, the OCR or payment reference, the delivery date or the notes of an unpaid supplier invoice are wrong or missing, e.g. a reading that found no due date and fell back on invoice date + 30 days; or the supplier takes the payment itself (autogiro, an account or card debit) and the invoice should not wait under Att betala (auto_debit: true); or the invoice has no underlag (document_id null) and its PDF sits in the inbox, e.g. under kontantmetoden, where no verifikat exists before the payment.',
    doNotUseFor:
      'Amounts, VAT or lines (credit the invoice and register a new one), the account of a line (gnubok_update_supplier_invoice_item_account), paid, credited or reversed invoices, or the date and number of a booked invoice (correct the verifikat: gnubok_correct_entry).',
    pitfalls: [
      'A paid, partially paid, credited or reversed invoice answers 400 SI_EDIT_INVALID_STATUS.',
      'invoice_date or supplier_invoice_number on an invoice with a registration verifikat answers 400 SI_EDIT_VERIFIKAT_LOCKED with details.fields and details.journal_entry_id. Resending the stored value is accepted.',
      'An issued self-billing invoice keeps its number and date: 409 SI_SELF_BILL_IMMUTABLE.',
      'At least one field beside supplier_invoice_id is required: otherwise 400 VALIDATION_ERROR.',
      'A payment, attest or booking that lands between staging and approval answers 409 SI_EDIT_CONFLICT (or SI_EDIT_VERIFIKAT_LOCKED): read the invoice again and stage anew.',
      'A new due_date does not move an open bank payment of the invoice (Betala via banken): the order keeps its requested_execution_date. When that day is not the new due date, the dry run\'s preview.warnings and the answer\'s warnings carry SI_PAYMENT_DAY_NOT_MOVED with payment_order_id and requested_execution_date; to pay on the new date, cancel the order (POST /payment-orders/{id}/cancel) and make a new payment. SI_BANK_PAYMENT_CHECK_FAILED when the orders could not be read. The due date changes either way.',
      'document_id only while the invoice has none: another one answers 409 SI_UNDERLAG_ALREADY_ATTACHED (further pages go on the verifikat). Only the document of an open inbox item: one on a verifikat, another supplier invoice or a bank row, a superseded version, or one no open inbox item carries answers 409 SI_UNDERLAG_NOT_AVAILABLE with details.reason (inbox_item_taken when another door took the item meanwhile); an unknown id 404 SI_UNDERLAG_NOT_FOUND. A self-billing invoice keeps its own document: 409 SI_SELF_BILL_IMMUTABLE.',
      'auto_debit: true is refused on a credit note (409 SI_AUTO_DEBIT_CREDIT_NOTE) and while a payment file or a bank payment carries the invoice (409 SI_AUTO_DEBIT_PAYMENT_UNDER_WAY, details.reason payment_file or bank_payment): it would then be paid twice. Neither refusal applies to false or to the stored value.',
      'An invoice under a VAT registration in another country keeps an invoice_date and delivery_date the registration covers: 400 SI_VAT_REGISTRATION_NOT_ACTIVE. A booked acquisition from another EU country keeps the day its VAT is reported on: a delivery_date that moves it answers 400 SI_EDIT_VERIFIKAT_LOCKED.',
    ],
    example: {
      request: { due_date: '2026-10-15' },
      response: {
        data: {
          supplier_invoice_id: '3b4c…',
          arrival_number: 118,
          supplier_invoice_number: '55012',
          status: 'approved',
          invoice_date: '2026-09-03',
          due_date: '2026-10-15',
          delivery_date: null,
          payment_reference: '5501200018',
          notes: null,
          currency: 'SEK',
          total: 6250,
          remaining_amount: 6250,
          registration_journal_entry_id: '6d7e…',
          document_id: '9a1f…',
          auto_debit: false,
        },
        meta: META,
      },
    },
  },
  input: z.object({
    supplier_invoice_id: SUPPLIER_INVOICE_ID,
    due_date: HEADER.due_date.describe('New due date, YYYY-MM-DD.'),
    payment_reference: HEADER.payment_reference.describe('OCR or other payment reference.'),
    notes: HEADER.notes,
    delivery_date: HEADER.delivery_date.describe('Delivery date, YYYY-MM-DD.'),
    invoice_date: HEADER.invoice_date.describe('Only while the invoice has no registration verifikat.'),
    supplier_invoice_number: HEADER.supplier_invoice_number.describe(
      "The supplier's own invoice number. Only while the invoice has no registration verifikat.",
    ),
    document_id: HEADER.document_id.describe(
      "Attach the invoice's underlag while it has none: the document_id of an open inbox item.",
    ),
    auto_debit: HEADER.auto_debit.describe(
      'true: the supplier takes the payment itself (autogiro, card or account debit), so the invoice leaves Att betala and payments until the debit is matched. false takes the mark off.',
    ),
  }),
  output: SupplierInvoiceHeaderState,
  errorCodes: [
    'SI_NOT_FOUND',
    'VALIDATION_ERROR',
    'SI_EDIT_INVALID_STATUS',
    'SI_SELF_BILL_IMMUTABLE',
    'SI_EDIT_VERIFIKAT_LOCKED',
    'SI_EDIT_CONFLICT',
    'SI_UNDERLAG_ALREADY_ATTACHED',
    'SI_UNDERLAG_NOT_FOUND',
    'SI_UNDERLAG_NOT_AVAILABLE',
    'SI_AUTO_DEBIT_CREDIT_NOTE',
    'SI_AUTO_DEBIT_PAYMENT_UNDER_WAY',
    'SI_VAT_REGISTRATION_NOT_ACTIVE',
  ],
  mcp: {
    name: 'gnubok_update_supplier_invoice',
    title: 'Update Supplier Invoice',
    description:
      'Stage a change to the header of an unpaid supplier invoice: due_date, payment_reference, notes, delivery_date, auto_debit (autogiro, card), or document_id for its missing underlag. invoice_date and supplier_invoice_number only before the registration verifikat. Books nothing.',
    keywords: [
      'dras automatiskt',
      'autogiro leverantörsfaktura',
      'kortdragning',
      'bifoga underlag leverantörsfaktura',
      'koppla pdf leverantörsfaktura',
      'ändra förfallodatum',
      'förfallodag leverantörsfaktura',
      'ändra leverantörsfaktura',
      'uppdatera leverantörsfaktura',
      'ocr leverantörsfaktura',
      'betalningsreferens',
      'update supplier invoice',
      'due date',
    ],
    stage: {
      pendingType: 'update_supplier_invoice',
      title: (_input, preview) => {
        return mapTitleText(
          stagedTitle('update_supplier_invoice')`Ändra leverantörsfaktura ${supplierInvoiceTitleNumber(preview)}`,
          (text) => text.trim(),
        )
      },
      // The approver reads what the agent reads: an open bank payment that
      // keeps its own day, or a check of it that could not run
      // (preview.warnings), goes on the approval card.
      extras: (_input, preview) => {
        const notes = (Array.isArray(preview.warnings) ? preview.warnings : [])
          .map((warning: unknown) => (warning as { message_sv?: unknown } | null)?.message_sv)
          .filter((note): note is string => typeof note === 'string')
        return notes.length > 0 ? { complianceNote: notes.join(' ') } : {}
      },
    },
  },
  run: async (ctx, { supplier_invoice_id, ...patch }, { dryRun }) => {
    const outcome = await updateSupplierInvoiceHeader(ctx, supplier_invoice_id, patch, { dryRun, columns: HEADER_COLUMNS })
    if (!outcome.ok) return outcome
    if (outcome.dryRun) return { ok: true, dryRun: true, preview: toHeaderState(outcome.preview) }
    return {
      ok: true,
      data: toHeaderState(outcome.data) as z.infer<typeof SupplierInvoiceHeaderState>,
      ...(outcome.warnings ? { warnings: outcome.warnings } : {}),
    }
  },
})

// ---------------------------------------------------------------------------
// supplier-invoices.update-item-account
// ---------------------------------------------------------------------------

export const supplierInvoicesUpdateItemAccount = defineOperation({
  id: 'supplier-invoices.update-item-account',
  kind: 'write',
  scope: 'suppliers:write',
  risk: 'high',
  reversible: true,
  docs: {
    summary: 'Move one supplier-invoice line to another account, correcting the registration verifikat inline.',
    description:
      'Changes the account of one line on an unsettled supplier invoice (registered, approved, overdue). When the invoice has a posted registration verifikat, the same verifikat is corrected inside itself through the inline rättelse (the old line is struck and replaced, split when the verifikat carries one line per account), logged with who and when (BFL 5 kap 5 §); that is only allowed in an open, unlocked period. Without a verifikat only the line changes. A standard BAS account missing from the chart is added. Idempotent. Dry-runnable: the preview carries the planned rättelse lines.',
    useWhen: 'A supplier invoice line was booked on the wrong cost account (e.g. 6580 instead of 6550) and the period is still open.',
    doNotUseFor:
      'Settled invoices (paid, credited), locked or closed periods (storno through POST /journal-entries/{id}/reverse and a new verifikat), or changing amounts or VAT.',
    pitfalls: [
      'A settled invoice answers 409 SI_ITEM_ACCOUNT_SETTLED.',
      'A locked or closed period answers 409 JOURNAL_RATTELSE_PERIOD_LOCKED: past a lock, storno is the only lawful correction.',
      'When the verifikat was already corrected by hand and holds no matching line on the old account, the answer is 409 SI_ITEM_ACCOUNT_NO_MATCHING_LINE and nothing changes.',
      'A foreign-currency line moves the kronor the registration booked (the line at the invoice\'s stored rate); an invoice without that rate answers 409 SI_ITEM_ACCOUNT_FX_RATE_UNKNOWN and nothing changes.',
      'A line on an invoice under a VAT registration in another country cannot move to an account the Swedish VAT return reads (400 SI_VAT_REGISTRATION_SWEDISH_ACCOUNT). Where the company owes that VAT itself, a line cannot move to or from 3740, whose rounding carries none (400 SI_VAT_REGISTRATION_ROW_VAT).',
      'A line moved to leasing or hire of a personbil (5615, 5820) with more than half its VAT deducted (ML 13 kap. 22 §) is still moved, and the answer (and the dry run) carries meta.warnings PERSONBIL_VAT_ABOVE_HALF: show the user its text, which says when the full VAT is right.',
      'account_number is a STRING ("6550"), never a number.',
    ],
    example: {
      request: { account_number: '6550' },
      response: { data: { changed: true, corrected: true }, meta: META },
    },
  },
  input: z.object({
    supplier_invoice_id: SUPPLIER_INVOICE_ID,
    supplier_invoice_item_id: z.string().uuid().describe('The line id (items[].id from GET /supplier-invoices/{id}?expand=items).'),
    account_number: accountNumberSchema.describe('The BAS account to move the line to, as a string, e.g. "6550".'),
  }),
  output: z.object({
    changed: z.boolean().describe('False when the line was already on that account.'),
    corrected: z.boolean().optional().describe('True when the registration verifikat was corrected inline.'),
  }),
  errorCodes: [
    'SI_NOT_FOUND',
    'SI_ITEM_NOT_FOUND',
    'SI_ITEM_ACCOUNT_SETTLED',
    'SI_ITEM_ACCOUNT_NO_MATCHING_LINE',
    'SI_ITEM_ACCOUNT_FX_RATE_UNKNOWN',
    'SI_ITEM_ACCOUNT_PAYABLE',
    'SI_REVERSE_CHARGE_ACCOUNT',
    'SI_VAT_REGISTRATION_SWEDISH_ACCOUNT',
    'SI_VAT_REGISTRATION_ROW_VAT',
    'JOURNAL_RATTELSE_PERIOD_LOCKED',
    'JOURNAL_RATTELSE_REFUSED',
    'SI_ITEM_ACCOUNT_UPDATE_FAILED',
  ],
  http: {
    method: 'PATCH',
    path: '/api/v1/companies/:companyId/supplier-invoices/:id/items/:itemId',
    pathParams: { id: 'supplier_invoice_id', itemId: 'supplier_invoice_item_id' },
  },
  mcp: {
    name: 'gnubok_update_supplier_invoice_item_account',
    title: 'Move Supplier Invoice Line',
    description:
      'Stage moving one supplier invoice line to another account. A posted registration verifikat is corrected inline in the same verifikat (open, unlocked period only; storno otherwise). Refused for settled invoices.',
    keywords: ['byt konto leverantörsfaktura', 'fel konto', 'flytta rad', 'rätta konto', 'omkontering'],
    stage: {
      pendingType: 'update_supplier_invoice_item_account',
      title: (input) => stagedTitle('update_supplier_invoice_item_account')`Flytta leverantörsfakturarad till konto ${String(input.account_number)}`,
      extras: (_input, preview) => previewWarningsNote(preview),
    },
  },
  run: (ctx, { supplier_invoice_id, supplier_invoice_item_id, account_number }, { dryRun }) =>
    moveSupplierInvoiceItemAccount(ctx, supplier_invoice_id, supplier_invoice_item_id, account_number, { dryRun }),
})

// ---------------------------------------------------------------------------
// supplier-invoices.change-supplier
// ---------------------------------------------------------------------------

export const supplierInvoicesChangeSupplier = defineOperation({
  id: 'supplier-invoices.change-supplier',
  kind: 'write',
  scope: 'suppliers:write',
  // High: the supplier decides who is paid, and a posted verifikat's text is
  // corrected.
  risk: 'high',
  reversible: true,
  docs: {
    summary: 'Move an unpaid, unattested supplier invoice to another supplier, correcting the registration verifikat\'s text inline.',
    description:
      'Byt leverantör: for a supplier invoice registered on the wrong supplier. Only while nothing has been decided on it: unsettled (registered or overdue), nothing paid, not attested (no attest mark and no approval in the attest round), no payment file, bank payment or "inlagd i banken" mark under way, never a credit note or a självfaktura. The new supplier must be of the same kind (svensk, EU, utanför EU), since the kind decides how the moms is booked, and must not already hold a live invoice with the same number. A posted registration verifikat names the supplier in its text (the motpart, BFL 5 kap 7 §): the text is corrected inside the same verifikat through the inline rättelse, logged with who and when (BFL 5 kap 5 § and 9 §), which only an open, unlocked period takes. Amounts, accounts, lines and dates do not change. The payee check follows the new supplier\'s card from then on. Idempotent. Dry-runnable: the preview carries the new verifikat text.',
    useWhen:
      'A supplier invoice was registered on the wrong supplier (a similar name, a mismatched bank account in the payee alert) and is not yet attested or paid.',
    doNotUseFor:
      'Attested, paid or credited invoices, a verifikat in a closed or locked period, or a supplier of another kind: credit the invoice (gnubok_credit_supplier_invoice) and register its inbox item again on the right supplier. Not for correcting the supplier card itself (gnubok_update_supplier).',
    pitfalls: [
      'An attested invoice answers 409 SI_CHANGE_SUPPLIER_ATTESTED: an attest is never moved to another payee.',
      'A payment recorded, or a paid or credited status, answers 409 SI_CHANGE_SUPPLIER_NOT_UNPAID; a payment file, bank payment or the inlagd-i-banken mark answers 409 SI_CHANGE_SUPPLIER_PAYMENT_UNDER_WAY.',
      'A new supplier of another kind answers 409 SI_CHANGE_SUPPLIER_OTHER_KIND; one already holding the number answers 409 SI_CHANGE_SUPPLIER_DUPLICATE_NUMBER with details.existing.',
      'A registration verifikat in a closed or locked period, or behind the lock date, answers 409 SI_CHANGE_SUPPLIER_PERIOD_LOCKED, also when its text needs no correction: past a lock only a credit and a new registration correct it.',
      'A payment or credit that lands between staging and approval answers the refusal the approval reads: 409 SI_CHANGE_SUPPLIER_NOT_UNPAID (an attest: SI_CHANGE_SUPPLIER_ATTESTED).',
      'The move is one database transaction on the locked invoice, the verifikat text included. A change to the invoice after the approval read it answers 409 SI_CHANGE_SUPPLIER_CONFLICT (read the invoice again and stage anew); a payment row, approval, payment file or bank payment committed before the move answers its own refusal. Every refusal leaves the invoice on its supplier and the verifikat text as it was. A write that comes after the move meets the invoice on the new supplier: a payment file, a payment recorded by mark-paid or a bank match, a Bokför of the registration or a credit, worked out for the old supplier, is refused (409 SI_BATCH_PAYEE_CHANGED, 409 SI_SUPPLIER_CHANGED). A bank payment order checks its payee against the account the invoice states or the new supplier\'s card. An approval or the inlagd-i-banken mark carries no supplier and lands on the new one.',
    ],
    example: {
      request: { supplier_id: '7a8b…' },
      response: {
        data: {
          supplier_invoice_id: '3b4c…',
          supplier_id: '7a8b…',
          previous_supplier_id: '1c2d…',
          changed: true,
          corrected_journal_entry_id: '6d7e…',
        },
        meta: META,
      },
    },
  },
  input: z.object({
    supplier_invoice_id: SUPPLIER_INVOICE_ID,
    supplier_id: z.string().uuid().describe('The supplier the invoice belongs to, from GET /suppliers.'),
  }),
  output: z.object({
    supplier_invoice_id: z.string().uuid(),
    supplier_id: z.string().uuid(),
    previous_supplier_id: z.string().uuid(),
    changed: z.boolean().describe('False when the invoice was on that supplier already.'),
    corrected_journal_entry_id: z
      .string()
      .uuid()
      .nullable()
      .describe('The registration verifikat whose text was corrected inline, when one was.'),
  }),
  errorCodes: [
    'SI_NOT_FOUND',
    'SUPPLIER_NOT_FOUND',
    'SI_CHANGE_SUPPLIER_CREDIT_NOTE',
    'SI_SELF_BILL_IMMUTABLE',
    'SI_CHANGE_SUPPLIER_NOT_UNPAID',
    'SI_CHANGE_SUPPLIER_ATTESTED',
    'SI_CHANGE_SUPPLIER_PAYMENT_UNDER_WAY',
    'SI_CHANGE_SUPPLIER_OTHER_KIND',
    'SI_CHANGE_SUPPLIER_DUPLICATE_NUMBER',
    'SI_CHANGE_SUPPLIER_PERIOD_LOCKED',
    'SI_CHANGE_SUPPLIER_CONFLICT',
    'JOURNAL_RATTELSE_REFUSED',
    'TRANSIENT_ERROR',
  ],
  http: {
    method: 'POST',
    path: '/api/v1/companies/:companyId/supplier-invoices/:id/change-supplier',
    pathParams: { id: 'supplier_invoice_id' },
  },
  mcp: {
    name: 'gnubok_change_supplier_invoice_supplier',
    title: 'Change Supplier Invoice Supplier',
    description:
      'Stage moving an unpaid, unattested supplier invoice to the right supplier; a posted registration verifikat gets its text corrected inline. Refused when attested, paid, in payment, another supplier kind or past a lock: credit it and register the inbox item again.',
    keywords: ['byt leverantör', 'fel leverantör', 'ändra leverantör', 'flytta faktura till annan leverantör', 'wrong supplier', 'change supplier'],
    stage: {
      pendingType: 'change_supplier_invoice_supplier',
      title: (_input, preview) => {
        const to = (preview?.to as { name?: string } | undefined)?.name
        const number = supplierInvoiceTitleNumber(preview)
        return mapTitleText(
          to
            ? stagedTitle('change_supplier_invoice_supplier_to')`Byt leverantör på leverantörsfaktura ${number} till ${to}`
            : stagedTitle('change_supplier_invoice_supplier')`Byt leverantör på leverantörsfaktura ${number}`,
          (text) => text.replace(/\s+/g, ' ').trim(),
        )
      },
    },
  },
  run: (ctx, { supplier_invoice_id, supplier_id }, { dryRun }) =>
    changeSupplierInvoiceSupplier(ctx, supplier_invoice_id, supplier_id, { dryRun }),
})

// ---------------------------------------------------------------------------
// supplier-invoices.mark-paid
// ---------------------------------------------------------------------------

const PAYMENT = MarkSupplierInvoicePaidSchema.shape

export const supplierInvoicesMarkPaid = defineOperation({
  // The id of the hand-written v1 POST /supplier-invoices/{id}/mark-paid: one
  // operation, whose v1 door keeps its own public contract (own `lines`).
  id: 'supplier-invoices.mark-paid',
  kind: 'write',
  scope: 'suppliers:write',
  // Posts the payment verifikat; undone only by a storno.
  risk: 'high',
  reversible: false,
  docs: {
    summary: 'Mark a supplier invoice as paid from an account that has no bank row here, such as the owner\'s own money (2893, 2018).',
    description:
      'Markera som betald: books the payment on the invoice and settles it in one step, as the app\'s dialog does. Debit 2440 / Credit payment_account for an invoice that is booked; under kontantmetoden a never-booked invoice books its cost and moms against payment_account instead; a deferring company\'s unbooked invoice is registered first. The invoice\'s own document is the underlag of the payment verifikat. Without amount the payment is all that is left to pay. The preview carries the verifikat the approval posts.',
    useWhen:
      'A registered supplier invoice was paid from somewhere no bank row will arrive from: by the owner or a shareholder privately (2893 in an aktiebolag, 2018 in an enskild firma), from the skattekonto (1630), in cash (1910) or from a bank account that is not connected.',
    doNotUseFor:
      'A payment that is a bank row in Accounted: match the row instead (gnubok_match_batch_allocate), or it is booked twice. A payment already on a posted verifikat: link it (gnubok_link_supplier_invoice_to_voucher). An employee\'s receipt that never was a supplier invoice (gnubok_create_expense_claim).',
    pitfalls: [
      'State payment_account when the money did not leave the company\'s primary bank account: omitted, that account is credited. A balance-sheet account other than 2440, 1510, the 26xx moms accounts and årets resultat, else SI_PAID_ACCOUNT_NOT_ALLOWED.',
      'SI_PAID_LIKELY_DUPLICATE: a bank row that may be this payment exists (details.candidates). Match the row, or correct the double booking when match_reason is already_booked. force only after the person has confirmed that the payment is another one.',
      'A foreign invoice needs amount_sek (the SEK that left payment_account), or exchange_rate_difference when it is booked on 2440; amount stays in the invoice\'s currency.',
      'SI_PAID_LIKELY_BOOKED: a posted verifikat of the same amount, linked to no invoice, may be this payment (details.vouchers). Link it with gnubok_link_supplier_invoice_to_voucher; a verifikat paid from skattekontot or 2820 cannot be linked, so tell the person instead. force only after the person has confirmed that the payment is another one.',
      'VOUCHER_POSTED_NOT_LINKED: a verifikat already books this payment (details.journal_entry_id). Link it instead of booking another.',
      'PAYMENT_ALREADY_RECORDED: the invoice holds a payment of the same amount and date. Send expected_journal_entry_id only when this is another payment.',
      'The preview is what the approval books. When the invoice, its payments or its rows change before the approval, it is refused with SI_PAID_PROPOSAL_CHANGED: propose it again.',
    ],
    example: {
      request: { supplier_invoice_id: '3b4c…', payment_date: '2026-05-13', payment_account: SE_AKTIEBOLAG.equity.settlement.contribution },
      response: {
        data: {
          supplier_invoice_id: '3b4c…',
          status: 'paid',
          paid_amount: 1250,
          remaining_amount: 0,
          paid_at: '2026-05-13T12:00:00.000Z',
          journal_entry_id: '7b3a…',
          registration_journal_entry_id: '5d1f…',
        },
        meta: META,
      },
    },
  },
  input: z.object({
    supplier_invoice_id: SUPPLIER_INVOICE_ID.describe('The supplier invoice id, from gnubok_list_supplier_invoices.'),
    // Required, unlike in the dialog, which shows a person today's date.
    payment_date: PAYMENT.payment_date.unwrap().describe('The day the money left, YYYY-MM-DD, not after today.'),
    payment_account: PAYMENT.payment_account.describe(
      'The BAS account the money came from, as a string: 2893 when the owner paid privately in an aktiebolag, 2018 in an enskild firma, 1630 skattekonto. Omitted: the company\'s primary bank account.',
    ),
    amount: PAYMENT.amount.describe("A part payment, in the invoice's currency. Omitted: all that is left to pay."),
    amount_sek: PAYMENT.amount_sek,
    exchange_rate_difference: PAYMENT.exchange_rate_difference.describe(
      'Foreign-currency invoices only, instead of amount_sek: cleared SEK minus paid SEK, 0 for none.',
    ),
    notes: PAYMENT.notes.describe('A note kept on the payment.'),
    force: PAYMENT.force.describe(
      'true only after the person confirmed that the bank row (SI_PAID_LIKELY_DUPLICATE) or the verifikat (SI_PAID_LIKELY_BOOKED) is another payment. The approver sees what it overrides.',
    ),
    expected_journal_entry_id: PAYMENT.expected_journal_entry_id,
    expected_fingerprint: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional()
      .describe('fingerprint of a preview you already showed: refused when the payment would no longer be booked as it says.'),
  }),
  output: z.object({
    supplier_invoice_id: z.string().uuid(),
    status: z.enum(['paid', 'partially_paid']),
    paid_amount: z.number(),
    remaining_amount: z.number(),
    paid_at: z.string().nullable(),
    journal_entry_id: z.string().uuid().describe('The payment verifikat.'),
    registration_journal_entry_id: z.string().uuid().nullable(),
  }),
  errorCodes: [
    'SI_NOT_FOUND',
    'VALIDATION_ERROR',
    'PAYMENT_DATE_IN_FUTURE',
    'SI_PAID_ACCOUNT_NOT_ALLOWED',
    'SI_PAID_NOT_PAYABLE',
    'SI_PAID_ALREADY',
    'SI_BANK_PAYMENT_UNDER_WAY',
    'VOUCHER_POSTED_NOT_LINKED',
    'SI_PAID_PERIOD_LOCKED',
    'INVOICE_PAID_NO_FISCAL_PERIOD',
    'PAYMENT_ALREADY_RECORDED',
    'MATCH_SI_AMOUNT_EXCEEDS_REMAINING',
    'SI_CASH_NO_ROWS',
    'SI_CASH_PARTIAL_UNSUPPORTED',
    'SI_FX_RATE_MISSING',
    'SI_PAID_SEK_UNRESOLVED',
    'ACCOUNTS_NOT_IN_CHART',
    'JOURNAL_LINE_NEGATIVE_AMOUNT',
    'SI_PAID_LIKELY_DUPLICATE',
    'SI_PAID_LIKELY_BOOKED',
    'SI_PAID_PROPOSAL_CHANGED',
    'SI_SUPPLIER_CHANGED',
    'SI_PAID_FAILED',
  ],
  mcp: {
    name: 'gnubok_mark_supplier_invoice_as_paid',
    title: 'Mark Supplier Invoice As Paid',
    description:
      'Stage marking a supplier invoice as paid when no bank row pays it, e.g. the owner paid privately (payment_account 2893 or 2018). One proposal books the payment and settles the invoice, its document as underlag. A bank row pays it: gnubok_match_batch_allocate.',
    keywords: [
      'markera leverantörsfaktura som betald',
      'betald leverantörsfaktura',
      'betala leverantörsfaktura privat',
      'betald privat',
      'betald av ägaren',
      'privat utlägg',
      'ägarlån',
      'aktieägarlån',
      'skuld till ägare',
      'registrera betalning',
    ],
    stage: {
      pendingType: 'mark_supplier_invoice_paid',
      title: (_input, preview) => {
        const details = [
          preview?.supplier_name,
          `${String(preview?.payment_amount ?? '')} ${String(preview?.currency ?? '')}`,
        ].filter(Boolean).join(', ')
        return mapTitleText(
          stagedTitle('mark_supplier_invoice_paid')`Betald leverantörsfaktura ${supplierInvoiceTitleNumber(preview)} (${details})`,
          (text) => text.replace(/\s+/g, ' ').trim(),
        )
      },
      // What the approver saw is what is booked: a changed primary bank
      // account does not move the credit, and a payment, a credit or a changed
      // row that landed in between refuses the approval (the fingerprint).
      pinParams: (input, preview) => ({
        ...input,
        amount: preview.payment_amount,
        payment_date: preview.payment_date,
        payment_account: preview.payment_account,
        expected_fingerprint: preview.fingerprint,
      }),
      extras: (_input, preview) => ({
        next: {
          description:
            'After approval the invoice is paid (or partly paid), and its document counts as the underlag of the payment. The supplier ledger shows what is still open.',
          tool: 'gnubok_get_supplier_ledger',
        },
        periodDate: String(preview.payment_date),
        // A duplicate the caller answered past: the approver reads which.
        ...previewWarningsNote(preview),
      }),
    },
  },
  run: (ctx, { supplier_invoice_id, expected_fingerprint, ...payment }, { dryRun }) =>
    markSupplierInvoicePaid(ctx, supplier_invoice_id, supplierSettlementInput(payment), {
      dryRun,
      expectedFingerprint: expected_fingerprint,
    }),
})

// ---------------------------------------------------------------------------
// supplier-invoices.set-off-credit
// ---------------------------------------------------------------------------

const SETTLED = z.object({ supplier_invoice_id: z.string(), status: z.string(), remaining_amount: z.number() })

/**
 * The invoices of a set-off that wait for attest and can still get it. The
 * set-off takes them, as in the app, but an invoice it has lowered is past the
 * statuses attest takes (ATTESTABLE_SUPPLIER_INVOICE_STATUSES), and what is
 * left of it stays out of the payment files: attested first, it does not get
 * there. One that is part paid already is there, so nothing is asked.
 */
async function awaitsAttestWarnings({ supabase, companyId }: OperationContext, preview: Record<string, unknown>): Promise<OperationWarning[]> {
  const invoices = (preview.invoices as Array<{ supplier_invoice_id: string; supplier_invoice_number: string | null; arrival_number: number | null; status: string }>)
    .filter(canApproveSupplierInvoice)
  const waiting = await loadAttestBlockedInvoiceIds(supabase, companyId, invoices.map((invoice) => invoice.supplier_invoice_id))
  const named = invoices
    .filter((invoice) => waiting.has(invoice.supplier_invoice_id))
    .map((invoice) => supplierInvoiceReference(invoice.supplier_invoice_number, invoice.arrival_number))
    .join(', ')
  if (!named) return []
  return [{
    code: 'SI_SETOFF_AWAITS_ATTEST',
    message_sv: `Väntar på attest: ${named}. Attestera innan du godkänner kvittningen. En faktura som är kvittad kan inte attesteras, och det som är kvar att betala på den kommer inte med i betalfiler.`,
    message_en: `Waiting for attest: ${named}. Attest before you approve the set-off. An invoice that is set off can no longer be attested, and what is left to pay on it is kept out of payment files.`,
  }]
}

export const supplierInvoicesSetOffCredit = defineOperation({
  id: 'supplier-invoices.set-off-credit',
  kind: 'write',
  scope: 'suppliers:write',
  // Books a verifikat on 2440 and lowers the credit and the invoices. Undone
  // only by a storno of that verifikat, which restores them all.
  risk: 'high',
  reversible: true,
  docs: {
    summary: 'Set a supplier credit (a supplier invoice below zero) off against the same supplier\'s open invoices: one verifikat, each invoice lowered by its amount.',
    description:
      'Kvitta mot fakturor: books accounts payable against accounts payable, a debit for each invoice and one credit for the supplier credit, so the account does not move, and lowers what is left on the credit and on each invoice. No moms: the registration of the credit booked it. The same service as the button on the credit\'s page. The preview carries the verifikat the approval posts, and what is left afterwards.',
    useWhen:
      'A supplier credit registered on its own (gnubok_credit_supplier_invoice with inbox_item_id alone) is used against invoices of the same supplier that are still to be paid.',
    doNotUseFor:
      'A credit note for one whole registered invoice: gnubok_credit_supplier_invoice with that supplier_invoice_id credits and settles it at once. A credit the supplier pays back: match the bank row. A customer invoice against a supplier invoice: gnubok_book_counterparty_setoff.',
    pitfalls: [
      'supplier_invoice_id is the credit, with a total below zero: SI_SETOFF_NOT_A_CREDIT otherwise. Each allocation names an open invoice above zero: SETOFF_SUPPLIER_INVOICE_NOT_OPEN otherwise.',
      'SETOFF_AMOUNT_EXCEEDS_REMAINING: more than the invoice or the credit has left (details.remaining). A credit need not be used up; what is left stays open for the next invoice.',
      'SETOFF_INVOICE_NOT_BOOKED: book the credit or the invoice first (gnubok_book_supplier_invoice). Under kontantmetoden nothing is booked until it is paid, so nothing is set off there.',
      'SETOFF_PAYMENT_IN_FLIGHT: the invoice is in a payment file, a payment order or entered at the bank, for its full amount. Stop the payment first, or pick another invoice.',
      'SEK only. The date is not before the credit or any of the invoices, and not after today.',
      opensFiscalYearPitfall('A setoff_date', 'opens_fiscal_year', '422 SETOFF_NO_FISCAL_PERIOD'),
      'preview.warnings names an invoice that waits for attest: have it attested before the set-off is approved, since it cannot be attested afterwards.',
      'The preview is what the approval books. When what is left of the credit or of an invoice changes before the approval, it is refused: SI_SETOFF_PROPOSAL_CHANGED, or SETOFF_AMOUNT_EXCEEDS_REMAINING or SETOFF_SUPPLIER_INVOICE_NOT_OPEN when too little is left. Read the supplier ledger, and propose it again only if it is still to be set off.',
      'A mistake is undone by reversing (storno) the set-off verifikat, which puts the credit and every invoice back.',
    ],
    example: {
      request: { supplier_invoice_id: '3b4c…', allocations: [{ supplier_invoice_id: '79f1…', amount: 1250 }], setoff_date: '2026-09-18' },
      response: {
        data: {
          journal_entry_id: '7b3a…',
          voucher_series: 'A',
          voucher_number: 214,
          setoff_date: '2026-09-18',
          amount: 1250,
          credit: { supplier_invoice_id: '3b4c…', status: 'paid', remaining_amount: 0 },
          invoices: [{ supplier_invoice_id: '79f1…', amount: 1250, status: 'partially_paid', remaining_amount: 11250 }],
        },
        meta: META,
      },
    },
  },
  input: z.object({
    supplier_invoice_id: z.string().uuid().describe('The credit: the supplier invoice below zero, from gnubok_list_supplier_invoices or the approval that registered it.'),
    allocations: z
      .array(
        z.object({
          supplier_invoice_id: z.string().uuid().describe('An open invoice of the same supplier.'),
          amount: z.number().positive().max(1_000_000_000).describe('In SEK: how much of the credit goes to this invoice.'),
        }),
      )
      .min(1)
      .max(50)
      .describe('The invoices the credit is set off against, each with its amount.'),
    setoff_date: isoDateSchema.optional().describe('The verifikat date, YYYY-MM-DD; today when omitted.'),
    expected_fingerprint: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional()
      .describe('fingerprint of a preview you already showed: refused when the set-off would no longer be what it says.'),
  }),
  output: z.object({
    journal_entry_id: z.string(),
    voucher_series: z.string(),
    voucher_number: z.number(),
    setoff_date: z.string(),
    amount: z.number(),
    credit: SETTLED,
    invoices: z.array(SETTLED.extend({ amount: z.number() })),
  }),
  errorCodes: [
    'SETOFF_SUPPLIER_INVOICE_NOT_FOUND',
    'SI_SETOFF_NOT_A_CREDIT',
    'SI_SETOFF_OTHER_SUPPLIER',
    'SI_SETOFF_DUPLICATE_INVOICE',
    'SETOFF_SUPPLIER_INVOICE_NOT_OPEN',
    'SETOFF_CURRENCY_UNSUPPORTED',
    'SETOFF_INVOICE_NOT_BOOKED',
    'SETOFF_PAYMENT_IN_FLIGHT',
    'SETOFF_INVALID_AMOUNT',
    'SETOFF_AMOUNT_EXCEEDS_REMAINING',
    'SETOFF_DATE_INVALID',
    'SETOFF_NO_FISCAL_PERIOD',
    'SETOFF_PERIOD_LOCKED',
    'VOUCHER_POSTED_NOT_LINKED',
    'SI_SETOFF_INVOICE_CHANGED',
    'SI_SETOFF_PROPOSAL_CHANGED',
    'SETOFF_BOOKING_FAILED',
  ],
  mcp: {
    name: 'gnubok_set_off_supplier_credit',
    title: 'Set Off Supplier Credit',
    description:
      'Stage a supplier credit (a supplier invoice below zero) set off against the same supplier\'s open invoices, each with its amount. One verifikat on 2440, no moms; the credit and the invoices are lowered.',
    keywords: [
      'kvitta kreditfaktura',
      'kvittning',
      'kvitta mot fakturor',
      'leverantörskredit',
      'kreditnota',
      'set-off',
      'offset supplier credit',
    ],
    stage: {
      pendingType: 'set_off_supplier_credit',
      title: (_input, preview) => {
        const details = [preview?.supplier_name, `${String(preview?.amount ?? '')} ${String(preview?.currency ?? '')}`].filter(Boolean).join(', ')
        return mapTitleText(
          stagedTitle('set_off_supplier_credit')`Kvitta leverantörskreditfaktura ${supplierInvoiceTitleNumber(preview)} (${details})`,
          (text) => text.replace(/\s+/g, ' ').trim(),
        )
      },
      // The day the preview showed, also when the approval comes on another,
      // and what it said is left (the fingerprint).
      pinParams: (input, preview) => ({ ...input, setoff_date: preview.setoff_date, expected_fingerprint: preview.fingerprint }),
      extras: (_input, preview) => ({
        periodDate: String(preview.setoff_date),
        next: {
          description: 'After approval the supplier ledger shows what is left to pay on the invoices, and of the credit.',
          tool: 'gnubok_get_supplier_ledger',
        },
        ...previewWarningsNote(preview),
      }),
    },
  },
  run: async (ctx, { supplier_invoice_id, allocations, setoff_date, expected_fingerprint }, { dryRun }) => {
    const setoff = {
      creditId: supplier_invoice_id,
      allocations: allocations.map((a) => ({ supplierInvoiceId: a.supplier_invoice_id, amount: a.amount })),
      setoffDate: setoff_date ?? null,
      expectedFingerprint: expected_fingerprint ?? null,
    }
    if (!dryRun) return bookCreditSetoff(ctx, setoff)
    const outcome = await previewCreditSetoff(ctx, setoff)
    if (!outcome.ok) return outcome
    const warnings = await awaitsAttestWarnings(ctx, outcome.preview)
    return warnings.length > 0 ? { ...outcome, preview: { ...outcome.preview, warnings } } : outcome
  },
})

// ---------------------------------------------------------------------------
// supplier-invoices.mark-bank-entered
// ---------------------------------------------------------------------------

export const supplierInvoicesMarkBankEntered = defineOperation({
  id: 'supplier-invoices.mark-bank-entered',
  kind: 'write',
  scope: 'suppliers:write',
  risk: 'low',
  reversible: true,
  docs: {
    summary: 'Mark a supplier invoice as entered in the internet bank ("inlagd i banken"), or clear the mark.',
    description:
      'Records that the payment was entered in the bank by hand, so the invoice stops showing as waiting to be paid. A mark, not a payment: it books nothing and changes no amount or status; the payment is still recorded by :mark-paid or the bank match, and the mark clears itself when one of those lands. entered=true needs an unpaid, payable invoice (approved, overdue, partially_paid, and registered where the company has no attest step: kontantmetoden, or no attest policy on; never a credit note); entered=false clears it in any status. Marking an already marked invoice keeps the first timestamp. Idempotent. Dry-runnable.',
    useWhen: 'The user paid the invoice by typing it into the internet bank (not through a betalfil) and wants the list to say so until the bank transaction arrives.',
    doNotUseFor: 'Recording the payment itself (POST /supplier-invoices/{id}/mark-paid) or payment batches (betalfil).',
    pitfalls: [
      'A registered invoice still waiting for attest (faktureringsmetoden with the attest policy on), a paid or credited invoice, or a credit note, answers 400 SI_BANK_ENTERED_NOT_PAYABLE with details.currentStatus.',
      'details.reason race means a payment landed between the read and the write: reload.',
    ],
    example: {
      request: { entered: true },
      response: { data: { supplier_invoice_id: '3b4c…', bank_entered_at: '2026-09-06T10:00:00.000Z' }, meta: META },
    },
  },
  input: z.object({
    supplier_invoice_id: SUPPLIER_INVOICE_ID,
    entered: z.boolean().describe('true marks the invoice as entered in the bank, false clears the mark.'),
  }),
  output: z.object({ supplier_invoice_id: z.string().uuid(), bank_entered_at: z.string().nullable() }),
  errorCodes: ['SI_NOT_FOUND', 'SI_BANK_ENTERED_NOT_PAYABLE'],
  http: {
    method: 'POST',
    path: '/api/v1/companies/:companyId/supplier-invoices/:id/bank-entered',
    pathParams: { id: 'supplier_invoice_id' },
  },
  run: async (ctx, { supplier_invoice_id, entered }, { dryRun }) => {
    const outcome = await setSupplierInvoiceBankEntered(ctx, supplier_invoice_id, entered, { dryRun })
    if (!outcome.ok || outcome.dryRun) return outcome
    return { ok: true, data: { supplier_invoice_id: outcome.data.id, bank_entered_at: outcome.data.bank_entered_at } }
  },
})
