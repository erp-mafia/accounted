/**
 * A bank row that looks like the payment of an invoice may already carry the
 * verifikat that IS that payment, booked from the bank side and never linked
 * to the invoice (the `already_booked` answer of
 * findDuplicatePaymentCandidatesForInvoice). Then nothing is booked twice and
 * a storno would take the only booking of the payment, for a kontantmetod
 * invoice the sale and its moms too, out of the books: the invoice is linked
 * to the verifikat instead.
 *
 * Whether it is that verifikat is the link's own judgement
 * (validateVoucherForInvoiceLink), so the advice never names a link that would
 * be refused. A row booked as income although the sale already stands on 1510
 * is not linkable: there the sale is booked twice and a rättelse is right.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Customer, Invoice } from '@/types'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { dbError } from '@/lib/errors/db-error'
import type { DuplicatePaymentCandidate } from './duplicate-payment-candidates'
import { validateVoucherForInvoiceLink } from './voucher-matching'
import { storedRemaining } from './voucher-matching-shared'

export interface BookedPaymentToLink {
  journal_entry_id: string
  /** `A47`. */
  voucher: string
  /** The invoice's share, when the verifikat holds more than the invoice has left. */
  amount?: number
}

/** The verifikat among `candidates` that the invoice can be linked to as its payment. Throws when that cannot be read. */
export async function bookedPaymentsToLink(
  supabase: SupabaseClient,
  companyId: string,
  invoice: Invoice & { customer?: Customer },
  candidates: ReadonlyArray<Pick<DuplicatePaymentCandidate, 'journal_entry_id' | 'match_reason'>>,
): Promise<BookedPaymentToLink[]> {
  const entryIds = new Set(
    candidates.flatMap((c) => (c.match_reason === 'already_booked' && c.journal_entry_id ? [c.journal_entry_id] : [])),
  )
  const linkable: BookedPaymentToLink[] = []
  for (const entryId of entryIds) {
    let share: number | undefined
    let verdict = await validateVoucherForInvoiceLink(supabase, companyId, invoice, entryId)
    // One bank row that paid several invoices: this one's share of it links.
    if (!verdict.ok && verdict.code === 'LINK_VOUCHER_AMOUNT_EXCEEDS_REMAINING') {
      share = storedRemaining(invoice)
      verdict = await validateVoucherForInvoiceLink(supabase, companyId, invoice, entryId, share)
    }
    if (!verdict.ok) {
      if (verdict.code === 'LINK_VOUCHER_DB_ERROR') {
        throw dbError({ message: String(verdict.details?.reason ?? verdict.code) }, 'the verifikat of the bank row')
      }
      continue
    }
    linkable.push({
      journal_entry_id: entryId,
      voucher: formatVoucher(verdict.voucher),
      ...(share !== undefined ? { amount: share } : {}),
    })
  }
  return linkable
}
