import type { SupabaseClient } from '@supabase/supabase-js'
import { dbError } from '@/lib/errors/db-error'
import {
  creditNoteRefundedAmount,
  earlierCreditNotes,
  originalOpenBefore,
  type RefundPlanInvoiceCredit,
  type RefundPlanOriginal,
} from '@/lib/invoices/credit-note-refund-plan'
import { AMOUNT_TOLERANCE, creditIsSpent, type VoucherPaymentUse } from '@/lib/invoices/voucher-matching-shared'
import { roundOre } from '@/lib/money'
import { chunk } from '@/lib/utils'

/** What a kreditfaktura itself has used of the credit on its own verifikat; `amount` is both parts. */
export interface CreditNoteVoucherUse extends VoucherPaymentUse {
  /** What it has paid back to the customer. */
  refunded: number
  /** What it took off the invoice it credits: that much was open on it. */
  ownInvoice: number
  /** The credit note's total, positive. */
  creditTotal: number
}

interface CreditNoteRow {
  id: string
  journal_entry_id: string | null
  credited_invoice_id: string | null
  total: number | null
  paid_amount: number | null
  currency: string | null
}

type OriginalRow = RefundPlanOriginal & { id: string }

/** Under a krona is öresavrundning the invoice was settled without, not a debt the credit paid. */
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
      .select('id, journal_entry_id, credited_invoice_id, total, paid_amount, currency')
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
      const open = original ? originalOpenBefore(row, original, creditUsed) : 0
      const ownInvoice = open < ORE_LEFT_OPEN ? 0 : open
      if (refunded <= AMOUNT_TOLERANCE && ownInvoice === 0) continue
      byEntry.set(row.journal_entry_id!, {
        invoiceId: row.id,
        amount: roundOre(refunded + ownInvoice),
        currency: row.currency,
        creditTotal: Math.abs(Number(row.total) || 0),
        refunded,
        ownInvoice,
      })
    }
  }
  return byEntry
}

/**
 * The same use, read for an invoice in `invoiceCurrency`. In another currency
 * than the credit note's, what its own invoice took cannot be compared with
 * the verifikat: then it counts only when it took the whole credit.
 */
export function creditNoteUseFor(use: CreditNoteVoucherUse, invoiceCurrency: string): CreditNoteVoucherUse | undefined {
  if ((use.currency ?? 'SEK') === invoiceCurrency || creditIsSpent([use], Number(use.amount))) return use
  return use.refunded > 0 ? { ...use, amount: use.refunded, ownInvoice: 0 } : undefined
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
      'id, total, paid_amount, credit_notes:invoices!credited_invoice_id(id, status, creation_complete, total, paid_amount, journal_entry_id, created_at)',
    )
    .eq('company_id', companyId)
    .in('id', [...new Set(notes.map((note) => note.credited_invoice_id!))])
  if (error) throw dbError(error, 'the credited invoices')
  const originals = new Map(((data ?? []) as OriginalRow[]).map((row) => [row.id, row]))

  const earlier = new Map<string, RefundPlanInvoiceCredit>()
  for (const note of notes) {
    for (const before of earlierCreditNotes(note, originals.get(note.credited_invoice_id!)?.credit_notes)) {
      if (before.journal_entry_id) earlier.set(before.journal_entry_id, before)
    }
  }
  const creditUsed = new Map<string, number>()
  for (const part of chunk([...earlier.keys()], 100)) {
    const { data: rows, error: rowsError } = await supabase
      .from('invoice_payments')
      .select('journal_entry_id, invoice_id, amount')
      .eq('company_id', companyId)
      .in('journal_entry_id', part)
    if (rowsError) throw dbError(rowsError, 'what earlier credit notes paid')
    for (const row of (rows ?? []) as Array<{ journal_entry_id: string; invoice_id: string; amount: number | null }>) {
      const note = earlier.get(row.journal_entry_id)
      if (!note || note.id === row.invoice_id) continue
      creditUsed.set(note.id, roundOre((creditUsed.get(note.id) ?? 0) + (Number(row.amount) || 0)))
    }
  }
  return { originals, creditUsed }
}
