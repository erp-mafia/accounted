import type { SupabaseClient } from '@supabase/supabase-js'
import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils'
import { documentCurrency } from '@/lib/bookkeeping/ledger-line-amount'
import { dbError } from '@/lib/errors/db-error'
import {
  creditNoteRefundedAmount,
  earlierCreditNotes,
  originalOpenBefore,
  type RefundPlanInvoiceCredit,
  type RefundPlanOriginal,
} from '@/lib/invoices/credit-note-refund-plan'
import { AMOUNT_TOLERANCE, type VoucherPaymentUse } from '@/lib/invoices/voucher-matching-shared'
import { roundOre } from '@/lib/money'
import { creditNoteCreditUsed, type CreditNoteLink } from '@/lib/reports/credit-note-settlement'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { chunk } from '@/lib/utils'

/** What a kreditfaktura itself has used of the credit on its own verifikat; `amount` is both parts. */
export interface CreditNoteVoucherUse extends VoucherPaymentUse {
  /** What it has paid back to the customer. */
  refunded: number
  /** What it took off the invoice it credits: that much was open on it. */
  ownInvoice: number
  /** The credit note's total, positive. */
  creditTotal: number
  /** Its own rate to kronor. */
  exchangeRate: number | null
  /** ROT/RUT: Skatteverket's share is not always on the verifikat's 151x side. */
  hasDeduction: boolean
}

interface CreditNoteRow {
  id: string
  journal_entry_id: string | null
  credited_invoice_id: string | null
  total: number | null
  paid_amount: number | null
  currency: string | null
  exchange_rate: number | null
  deduction_total: number | null
}

type EarlierNote = RefundPlanInvoiceCredit & { currency?: string | null; exchange_rate?: number | null }
type OriginalRow = Omit<RefundPlanOriginal, 'credit_notes'> & {
  id: string
  status: string
  credit_notes?: readonly EarlierNote[] | null
}

/** Under a krona, in kronor, is öresavrundning the invoice was settled without, not a debt the credit paid. */
const ORE_LEFT_OPEN = 1

/**
 * What a kreditfaktura has used of the credit on its own verifikat, per
 * verifikat, as a use of that voucher: what it paid back to the customer (the
 * refund has a verifikat of its own, so no payment row on the credit note's
 * shows it) and what it took off the invoice it credits (originalOpenBefore:
 * the credit of an unpaid invoice settled that one, and nothing is left for
 * another). link_invoice_to_voucher counts both the same way (20261227193710,
 * 20261230003000), so a credit is used once. Throws when a read fails.
 */
export async function creditNoteVoucherUses(
  supabase: SupabaseClient,
  companyId: string,
  journalEntryIds: readonly string[],
): Promise<Map<string, CreditNoteVoucherUse>> {
  const byEntry = new Map<string, CreditNoteVoucherUse>()
  for (const part of chunk([...journalEntryIds], 100)) {
    const { data, error } = await supabase
      .from('invoices')
      .select('id, journal_entry_id, credited_invoice_id, total, paid_amount, currency, exchange_rate, deduction_total')
      .eq('company_id', companyId)
      .in('journal_entry_id', part)
      .not('credited_invoice_id', 'is', null)
    if (error) throw dbError(error, 'credit notes on the vouchers')
    const notes = ((data ?? []) as CreditNoteRow[]).filter((row) => row.journal_entry_id && row.credited_invoice_id)
    if (notes.length === 0) continue
    const { originals, creditUsed } = await readOriginals(supabase, companyId, notes)
    for (const row of notes) {
      const refunded = Math.max(0, creditNoteRefundedAmount(row))
      const original = originals.get(row.credited_invoice_id!)
      // Marked paid before paid_amount was recorded (paidByCustomer): nothing was open.
      const settled = !original || (original.status === 'paid' && original.paid_amount == null)
      const ownInvoice = settled ? 0 : Math.max(0, originalOpenBefore(row, original, creditUsed))
      if (refunded <= AMOUNT_TOLERANCE && ownInvoice === 0) continue
      byEntry.set(row.journal_entry_id!, {
        invoiceId: row.id,
        amount: roundOre(refunded + ownInvoice),
        currency: row.currency,
        creditTotal: Math.abs(Number(row.total) || 0),
        refunded,
        ownInvoice,
        exchangeRate: Number(row.exchange_rate) || null,
        hasDeduction: Number(row.deduction_total) > 0,
      })
    }
  }
  return byEntry
}

/**
 * The same use, read for an invoice in `invoiceCurrency` against what the
 * verifikat has on its settlement side (`sideTotal`), as the RPC reads it:
 *  - ROT/RUT: what the verifikat did not credit on 151x (Skatteverket's share,
 *    when no claim on 1513 was booked) is neither there to use nor used
 *    (`sideTotal` in kronor, also through the SEK-booked fallback);
 *  - under a krona on a kronor invoice is öre it was settled without;
 *  - in kronor, from a credit note in another currency, at its own rate; an
 *    invoice in another currency than a kronor credit note takes the whole
 *    verifikat or none of it, so a part already used leaves none.
 * Undefined when nothing of the credit is used.
 */
export function creditNoteUseFor(
  use: CreditNoteVoucherUse,
  invoiceCurrency: string,
  sideTotal: number,
): CreditNoteVoucherUse | undefined {
  const notOnSide = use.hasDeduction ? Math.max(0, roundOre(use.creditTotal - sideTotal)) : 0
  let creditTotal = roundOre(use.creditTotal - notOnSide)
  let ownInvoice = roundOre(use.ownInvoice - notOnSide)
  let currency = documentCurrency(use.currency)
  if (ownInvoice <= AMOUNT_TOLERANCE || (isLedgerCurrency(currency) && ownInvoice < ORE_LEFT_OPEN)) {
    ownInvoice = 0
  } else if (currency !== invoiceCurrency) {
    const rate = isLedgerCurrency(invoiceCurrency) ? use.exchangeRate : null
    ownInvoice = roundOre(rate ? ownInvoice * rate : creditTotal)
    if (rate) creditTotal = roundOre(creditTotal * rate)
    if (rate) currency = invoiceCurrency
  }
  if (use.refunded <= AMOUNT_TOLERANCE && ownInvoice === 0) return undefined
  return { ...use, currency, creditTotal, ownInvoice, amount: roundOre(use.refunded + ownInvoice) }
}

/** The credited invoices with their credit notes, and what those credit notes' verifikat paid on other invoices. */
async function readOriginals(
  supabase: SupabaseClient,
  companyId: string,
  notes: readonly CreditNoteRow[],
): Promise<{ originals: Map<string, OriginalRow>; creditUsed: Map<string, number> }> {
  const { data, error } = await supabase
    .from('invoices')
    .select(
      'id, status, total, paid_amount, credit_notes:invoices!credited_invoice_id(id, status, creation_complete, total, paid_amount, journal_entry_id, created_at, currency, exchange_rate)',
    )
    .eq('company_id', companyId)
    .in('id', [...new Set(notes.map((note) => note.credited_invoice_id!))])
  if (error) throw dbError(error, 'the credited invoices')
  const originals = new Map(((data ?? []) as OriginalRow[]).map((row) => [row.id, row]))

  const earlier = new Map<string, EarlierNote>()
  for (const note of notes) {
    for (const before of earlierCreditNotes(note, originals.get(note.credited_invoice_id!)?.credit_notes)) {
      if (before.journal_entry_id) earlier.set(before.id, before)
    }
  }
  const links: CreditNoteLink[] = []
  for (const part of chunk([...new Set([...earlier.values()].map((note) => note.journal_entry_id!))], 100)) {
    const rows = await fetchAllRows<Omit<CreditNoteLink, 'invoice'>>(({ from, to }) =>
      supabase
        .from('invoice_payments')
        .select('invoice_id, journal_entry_id, amount, currency, payment_exchange_rate, payment_date')
        .eq('company_id', companyId)
        .in('journal_entry_id', part)
        .order('id')
        .range(from, to),
    )
    links.push(...rows.map((row) => ({ ...row, invoice: null })))
  }
  // Totals here are whole, ROT/RUT share included, on the original and on every
  // credit note alike; creditNoteUseFor takes the share off once.
  // The kundreskontra's reading of a set-off, in the credit note's own currency.
  const creditUsed = creditNoteCreditUsed(
    [...earlier.values()].map((note) => ({
      ...note,
      credit_links: links.filter((link) => link.journal_entry_id === note.journal_entry_id),
    })),
  )
  return { originals, creditUsed }
}
