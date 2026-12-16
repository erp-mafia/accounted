/**
 * The kontering of a supplier invoice as a person reads it on the invoice and
 * on its document: which accounts take which amounts, debet and kredit.
 *
 *   - booked: the lines of the verifikat that booked the invoice as posted
 *     (its registration verifikat, or one that stands for it; else the one
 *     that booked it whole at payment: under kontantmetoden the payment's,
 *     paid with private funds the utlägg's), with its number, its date and
 *     whether a storno has since reversed it;
 *   - preview: not booked yet, the lines "Bokför" would post, from the Bokför
 *     step's own dry run (book-service.ts bookSupplierInvoice), which builds
 *     them with the builder that posts them, shown as they will be stored: a
 *     foreign invoice's line with its amount in the invoice's currency, as
 *     the posted line has it. Never a second line generator: a preview that
 *     drifts from the booking is worse than none;
 *   - none: why it books nothing (yet), in the words the Bokför step itself
 *     would answer with: kontantmetoden books at payment, a credit note is
 *     not booked through that step, an invoice without rows, a locked
 *     period, no open fiscal year.
 *
 * Read only: the dry run writes nothing (the hand-back to a standing
 * registration is skipped on a dry run). Every query filters by company_id
 * beside RLS.
 */
import type { EntryPreviewLine } from '@/lib/bookkeeping/entry-preview'
import { storedLineValues } from '@/lib/bookkeeping/line-balance'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { checkAccountingMethod } from '@/lib/company/accounting-method'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import { bookSupplierInvoice } from '@/lib/supplier-invoices/book-service'
import { findStandingRegistration } from '@/lib/supplier-invoices/standing-registration'
import type { JournalEntrySourceType } from '@/types'

/** One line as the kontering shows it. Amounts are SEK; a foreign line also carries its original amount. */
export interface BookingLine {
  account_number: string
  debit_amount: number
  credit_amount: number
  currency?: string | null
  amount_in_currency?: number | null
}

export type SupplierInvoiceBookingLines =
  | {
      state: 'booked'
      journal_entry: { id: string; voucher: string; entry_date: string; reversed: boolean }
      lines: BookingLine[]
    }
  | {
      state: 'preview'
      /** The date Bokför books on (the invoice date, or the EU goods acquisition date). */
      entry_date: string
      lines: BookingLine[]
      balanced: boolean
      /** Rows with a periodisering get their schedules when the invoice is booked. */
      creates_accrual_schedules: boolean
    }
  | {
      state: 'none'
      /** The Bokför step's refusal code (SI_BOOK_CASH_METHOD, PERIOD_LOCKED, ...). */
      code: string
      message_sv: string
      message_en: string
    }

type Failure = Extract<OperationOutcome<never>, { ok: false }>

interface PostedEntry {
  id: string
  source_type: string | null
  voucher_series: string | null
  voucher_number: number | null
  entry_date: string
  status: string
  reversed_by_id: string | null
  lines: Array<{
    account_number: string
    debit_amount: number | string | null
    credit_amount: number | string | null
    currency: string | null
    amount_in_currency: number | string | null
    sort_order: number | null
  }> | null
}

const amount = (value: number | string | null | undefined): number => Number(value) || 0

/** What the kontering reads of a line the Bokför dry run previews. */
type PreviewedLine = Pick<EntryPreviewLine, 'account_number' | 'debit_amount' | 'credit_amount' | 'currency' | 'amount_in_currency'>

/** No account ids: the stored amounts do not depend on them. */
const NO_ACCOUNT_IDS = new Map<string, string>()

/**
 * The previewed lines as journal_entry_lines will store them, by the engine's
 * own reading (storedLineValues): each amount to the öre, the line's currency
 * and the amount in it. So a preview shows what the posted lines then show,
 * a foreign invoice's original amount included, and never the builder's raw
 * figures.
 */
function storedPreviewLines(lines: PreviewedLine[]): BookingLine[] {
  return storedLineValues(
    lines.map((line) => ({
      account_number: line.account_number,
      debit_amount: line.debit_amount,
      credit_amount: line.credit_amount,
      ...(line.currency ? { currency: line.currency } : {}),
      ...(line.amount_in_currency != null ? { amount_in_currency: line.amount_in_currency } : {}),
    })),
    NO_ACCOUNT_IDS,
  ).map((line) => ({
    account_number: line.account_number,
    debit_amount: line.debit_amount,
    credit_amount: line.credit_amount,
    currency: line.currency,
    amount_in_currency: line.amount_in_currency,
  }))
}

/** The refusal in the words the Bokför step answers it with, in both languages. */
function refusal(failure: Pick<Failure, 'code' | 'details' | 'error'>): Extract<SupplierInvoiceBookingLines, { state: 'none' }> {
  const entry = getErrorEntry(failure.code)
  const say = (locale: 'sv' | 'en') =>
    getErrorMessage(
      failure.error ?? {
        error: {
          code: failure.code,
          message: entry?.message_sv ?? '',
          message_en: entry?.message_en,
          details: failure.details,
        },
      },
      { locale, context: 'supplier_invoice' },
    )
  return { state: 'none', code: failure.code, message_sv: say('sv'), message_en: say('en') }
}

/**
 * The registration verifikat's posted lines, in their order. Null when the
 * verifikat is not the company's (or not there).
 */
async function readPostedEntry(ctx: OperationContext, entryId: string): Promise<PostedEntry | null> {
  const { data, error } = await ctx.supabase
    .from('journal_entries')
    .select(
      'id, source_type, voucher_series, voucher_number, entry_date, status, reversed_by_id, lines:journal_entry_lines(account_number, debit_amount, credit_amount, currency, amount_in_currency, sort_order)',
    )
    .eq('id', entryId)
    .eq('company_id', ctx.companyId)
    .maybeSingle()
  if (error) throw new Error(`booking lines: verifikat read failed: ${error.message}`)
  return (data as PostedEntry | null) ?? null
}

/**
 * The posted registration that stands for an invoice naming none
 * (standing-registration.ts), where Bokför would hand the invoice back to it.
 * Read, never relinked: the view writes nothing.
 */
async function readStandingRegistration(ctx: OperationContext, supplierInvoiceId: string): Promise<PostedEntry | null> {
  const standing = await findStandingRegistration(ctx.supabase, ctx.companyId, supplierInvoiceId)
  return standing ? readPostedEntry(ctx, standing.id) : null
}

/** A posted verifikat as the kontering shows it: its lines in their order. */
function bookedView(entry: PostedEntry): Extract<SupplierInvoiceBookingLines, { state: 'booked' }> {
  return {
    state: 'booked',
    journal_entry: {
      id: entry.id,
      voucher: formatVoucher(entry),
      entry_date: entry.entry_date,
      reversed: entry.status === 'reversed' || !!entry.reversed_by_id,
    },
    lines: [...(entry.lines ?? [])]
      .sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0))
      .map((line) => ({
        account_number: line.account_number,
        debit_amount: amount(line.debit_amount),
        credit_amount: amount(line.credit_amount),
        currency: line.currency,
        amount_in_currency: line.amount_in_currency == null ? null : amount(line.amount_in_currency),
      })),
  }
}

/**
 * The verifikat that book a supplier invoice whole at payment, with no
 * registration verifikat, kept in its payment_journal_entry_id: under
 * kontantmetoden the payment's (createSupplierInvoiceCashEntry), and for an
 * invoice paid with private funds the utlägg's (create.ts registers it as an
 * expense claim with the invoice's full kontering). A plain payment verifikat
 * (supplier_invoice_paid: the skuld against the bank) books no cost.
 */
const BOOKED_AT_PAYMENT: ReadonlySet<JournalEntrySourceType> = new Set(['supplier_invoice_cash_payment', 'expense_claim'])

/**
 * The kontering of one supplier invoice. `{ ok: false, code: 'SI_NOT_FOUND' }`
 * when the invoice is not the company's. Throws on a failed read.
 */
export async function readSupplierInvoiceBookingLines(
  ctx: OperationContext,
  supplierInvoiceId: string,
): Promise<{ ok: true; view: SupplierInvoiceBookingLines } | { ok: false; code: 'SI_NOT_FOUND' }> {
  const { data: row, error } = await ctx.supabase
    .from('supplier_invoices')
    .select('id, registration_journal_entry_id, payment_journal_entry_id')
    .eq('id', supplierInvoiceId)
    .eq('company_id', ctx.companyId)
    .maybeSingle()
  if (error) throw new Error(`booking lines: invoice read failed: ${error.message}`)
  const invoice = row as {
    id: string
    registration_journal_entry_id: string | null
    payment_journal_entry_id: string | null
  } | null
  if (!invoice) return { ok: false, code: 'SI_NOT_FOUND' }

  if (invoice.registration_journal_entry_id) {
    const entry = await readPostedEntry(ctx, invoice.registration_journal_entry_id)
    if (!entry) return { ok: true, view: refusal({ code: 'SI_BOOK_ALREADY_BOOKED' }) }
    return { ok: true, view: bookedView(entry) }
  }

  // Booked whole when it was paid (kontantmetoden, or private funds): that
  // verifikat is its kontering, whatever method the company has now.
  if (invoice.payment_journal_entry_id) {
    const entry = await readPostedEntry(ctx, invoice.payment_journal_entry_id)
    if (entry && BOOKED_AT_PAYMENT.has(entry.source_type as JournalEntrySourceType)) return { ok: true, view: bookedView(entry) }
  }

  // A registration booked from this invoice can stand while the invoice names
  // none: Bokför would hand the invoice back to it, so it is the booking,
  // whatever the invoice's status or the company's method now. Asked before
  // Bokför, which asks about credit notes and status first.
  const standing = await readStandingRegistration(ctx, supplierInvoiceId)
  if (standing) return { ok: true, view: bookedView(standing) }

  // A method that cannot be read is said, never guessed (accounted#58), and
  // not answered as a booking that failed.
  const method = checkAccountingMethod(
    await ctx.supabase.from('company_settings').select('accounting_method').eq('company_id', ctx.companyId).single(),
  )
  if (!method.ok) return { ok: true, view: refusal(method) }

  // Not booked: what Bokför would post, by its own dry run, or its refusal
  // as Bokför gives it (under kontantmetoden: booked when it is paid).
  const outcome = await bookSupplierInvoice(ctx, supplierInvoiceId, { dryRun: true })
  if (!outcome.ok) {
    if (outcome.code === 'SI_NOT_FOUND') return { ok: false, code: 'SI_NOT_FOUND' }
    // Booked between the reads: that registration is the booking.
    if (outcome.code === 'SI_BOOK_ALREADY_BOOKED') {
      const booked = await readStandingRegistration(ctx, supplierInvoiceId)
      if (booked) return { ok: true, view: bookedView(booked) }
    }
    return { ok: true, view: refusal(outcome) }
  }
  if (!outcome.dryRun) {
    // Unreachable: a dry run never books. Said, not assumed.
    throw new Error('booking lines: the Bokför dry run answered with a booking')
  }
  const preview = outcome.preview as {
    journal_entry: {
      entry_date: string
      balanced: boolean
      lines: PreviewedLine[]
    }
    creates_accrual_schedules?: boolean
  }
  return {
    ok: true,
    view: {
      state: 'preview',
      entry_date: preview.journal_entry.entry_date,
      lines: storedPreviewLines(preview.journal_entry.lines),
      balanced: preview.journal_entry.balanced,
      creates_accrual_schedules: preview.creates_accrual_schedules === true,
    },
  }
}
