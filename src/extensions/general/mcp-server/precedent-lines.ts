import { calculateConfidence } from '@/lib/bookkeeping/counterparty-templates'
import { counterpartyText, type PrecedentLines } from '@/lib/transactions/booking-precedent'
import type { Transaction } from '@/types'

/**
 * A booking on several lines in gnubok_suggest_categories: the lines of the
 * verifikat that booked the newest earlier row of the same counterparty with
 * the same amount (source 'precedent', precedentLines in
 * lib/transactions/booking-precedent.ts).
 *
 * A counterparty paid the same amount every month and booked on several
 * lines (pension with särskild löneskatt: 7412 with 7533 and 2514) had no
 * proposal an agent could book, since categorize_args carries one account
 * against the bank: the agent rebuilt the verifikat by hand every month. The
 * proposal carries the lines and the arguments of
 * gnubok_bulk_book_transactions that book them for this one row, which
 * stage the booking for a review. It is never booked by one click.
 */

/** The id of such a proposal: this prefix and the earlier verifikat's id. */
export const PRECEDENT_LINES_PROPOSAL_PREFIX = 'precedent_lines:'

type Row = Pick<Transaction, 'id' | 'amount' | 'merchant_name' | 'original_description' | 'description'>

/** The proposal for `tx` from its earlier verifikat's lines, as the tool lists it. */
export function precedentLinesProposal(tx: Row, replay: PrecedentLines): Record<string, unknown> {
  const accounts = [...new Set(replay.lines.map((l) => l.account).filter((a) => a !== replay.bank_account))]
  const count = replay.seen_count
  const times = `${count} ${count === 1 ? 'gång' : 'gånger'}`
  return {
    id: `${PRECEDENT_LINES_PROPOSAL_PREFIX}${replay.journal_entry_id}`,
    source: 'precedent',
    label: `Som förra gången: ${accounts.join(', ')}`,
    why:
      `Som förra gången: samma motpart och samma belopp bokfördes senast ${replay.date} på flera konton, ${times} med samma rader. ` +
      `Förslaget är det verifikatets rader (journal_entry_id) med banken på radens konto ${replay.bank_account}: ` +
      'bokför dem med bulk_book_args, som läggs för granskning, och stäm av beloppen mot underlaget först. ' +
      'Finns en registrerad faktura för betalningen, matcha raden mot den i stället',
    confidence: calculateConfidence(count),
    books_without_review: false,
    journal_entry_id: replay.journal_entry_id,
    lines: replay.lines,
    categorize_args: null,
    bulk_book_args: {
      tx_ids: [tx.id],
      entry_description: (counterpartyText(tx) ?? tx.description ?? 'Banktransaktion').slice(0, 500),
      manual_lines: replay.lines.map((l) => ({ account_number: l.account, debit_amount: l.debit, credit_amount: l.credit })),
    },
  }
}

/**
 * The row's list with the lines proposal in its place: after a learned
 * counterpart the tool lists first (the company's rule), ahead of everything
 * else.
 */
export function withPrecedentLines(list: readonly unknown[], lead: Record<string, unknown>): unknown[] {
  const at = list.findIndex((p) => {
    const q = p as { source?: string; contested?: boolean }
    return q.source !== 'counterparty' || q.contested === true
  })
  return at === -1 ? [...list, lead] : [...list.slice(0, at), lead, ...list.slice(at)]
}
