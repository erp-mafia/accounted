/**
 * Which bank row paid each open purchase made with one of the company's own
 * cards (lib/inkorg/card-payment.ts): the read behind "Någon av dessa?" and
 * the proposals the Inkorg makes for such a purchase instead of asking who
 * paid it.
 *
 * The caller passes the purchases and the company card each was paid with
 * (a number lib/documents/bank-match/known-cards.ts knows as the company's).
 * A card registered on an account no bank row comes in for
 * (lib/inkorg/payment-accounts.ts) is answered by that account's own ledger,
 * so no bank row is looked for: the answer is none, and the Inkorg offers to
 * book it against that account.
 *
 * Reads, for every purchase at once: the open rows and the booked rows
 * without underlag that carry one of the totals, or, for a purchase in
 * another currency, lie within the converted-amount tolerance of its kronor
 * value at Riksbanken's rate on its date, in the days the purchases span.
 * Throws on a failed read; the list answers without it then, and each
 * purchase asks as it would without a card.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { isKronorCurrency } from '@/lib/bookkeeping/currency-utils'
import { searchOpenBankRowsByAmount } from '@/lib/documents/inbox-bank-match'
import { itemStage } from '@/lib/documents/inbox-item-state'
import type { BookedPaymentItem } from '@/lib/inkorg/booked-payment'
import { cardPaymentDays, pairCardPayments, type CardPayment, type CardPaymentDocument, type CardPaymentRow } from '@/lib/inkorg/card-payment'
import { purchaseFacts } from '@/lib/inkorg/pairs'
import { paymentAccountOfCard, type InkorgPaymentAccount } from '@/lib/inkorg/payment-accounts'
import {
  convertedBand,
  paymentRowFilters,
  purchaseSek,
  readBookedRowsWithoutUnderlag,
  riksbankRateFor,
  sellerNames,
  type PaymentRowSearch,
  type RateFor,
} from './inbox-booked-payments'

export interface InboxCardPaymentDeps {
  rateFor?: RateFor
  /** The company's accounts no bank row comes in for (lib/inkorg/payment-accounts-read.ts); none when left out. */
  paymentAccounts?: readonly InkorgPaymentAccount[]
  /**
   * Bank rows the list already gives another document (its match on arrival
   * proposal, its booked payment): never a candidate here, so one row is
   * never proposed to two documents.
   */
  taken?: ReadonlySet<string>
}

export async function readInboxCardPayments(
  supabase: SupabaseClient,
  companyId: string,
  items: ReadonlyArray<BookedPaymentItem & { card: string }>,
  deps: InboxCardPaymentDeps = {},
): Promise<Map<string, CardPayment>> {
  const rateFor = deps.rateFor ?? riksbankRateFor(supabase)
  const out = new Map<string, CardPayment>()
  const documents: CardPaymentDocument[] = []
  for (const item of items) {
    if (itemStage(item) !== 'needs_action') continue
    const facts = purchaseFacts(item)
    if (!facts || !facts.date) continue
    // Booked against the card's own ledger: no bank row to look for.
    if (paymentAccountOfCard(deps.paymentAccounts ?? [], item.card)) {
      out.set(item.id, { kind: 'none', card: item.card })
      continue
    }
    documents.push({
      id: item.id,
      total: facts.total,
      currency: facts.currency,
      totalSek: await purchaseSek(facts.total, facts.currency, facts.date, rateFor),
      date: facts.date,
      names: sellerNames(item.extracted_data),
      card: item.card,
    })
  }
  if (documents.length === 0) return out

  const days = documents.map((d) => cardPaymentDays(d.date))
  const search: PaymentRowSearch = {
    from: days.reduce((min, d) => (d.from < min ? d.from : min), days[0].from),
    to: days.reduce((max, d) => (d.to > max ? d.to : max), days[0].to),
    amounts: documents.map((d) => d.total),
    bands: documents.flatMap((d) => (!isKronorCurrency(d.currency) && d.totalSek != null ? [convertedBand(d.totalSek)] : [])),
  }
  const open = await searchOpenBankRowsByAmount(supabase, companyId, { from: search.from, to: search.to, filters: paymentRowFilters(search) })
  const booked = await readBookedRowsWithoutUnderlag(supabase, companyId, search)
  const taken = deps.taken ?? new Set<string>()
  const rows: CardPaymentRow[] = [
    ...open.map((row) => ({ ...row, booked: null })),
    ...booked.map((row) => ({ ...row, booked: { journal_entry_id: row.journal_entry_id, voucher: row.voucher } })),
  ].filter((row) => !taken.has(row.id))
  for (const [id, answer] of pairCardPayments(documents, rows)) out.set(id, answer)
  return out
}
