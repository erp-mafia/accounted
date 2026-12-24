import type { SupabaseClient } from '@supabase/supabase-js'
import { OWN_TRANSFER_DAYS_APART, ownTransferPartner } from '@/lib/bookkeeping/own-account-detector'
import { isKronorCurrency } from '@/lib/bookkeeping/currency-utils'
import {
  accountProposal,
  businessAccount,
  ownTransferReasonSv,
  type BookingProposal,
  type OwnTransferPair,
} from '@/lib/bookkeeping/proposal'
import { isSkatteverketPayment } from '@/lib/bookkeeping/skatteverket-payment'
import { ownSkattekontoOcrFor } from '@/lib/bookkeeping/own-skattekonto-ocr'
import type { CounterLegTopology, TransferAccount } from '@/lib/cash-accounts/service'
import { addDaysIso, daysBetweenIso } from '@/lib/dates/iso'
import { whereInboxItemOpen } from '@/lib/documents/inbox-item-state'
import { roundOre } from '@/lib/money'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { chunk } from '@/lib/utils'
import type { Transaction } from '@/types'
import { carriesStrongerMatch } from './clearing-proposals'
import { isManagedPaymentsRow } from './managed-payments'

/**
 * A transfer between two of the company's own accounts, proposed from its two
 * open bank rows: the money left one account and came in on another, so each
 * row says what the other is. Which two rows are one transfer is
 * ownTransferPartner's answer (lib/bookkeeping/own-account-detector.ts); this
 * file reads the rows it asks about, withholds a pair either side of which is
 * something else already, and builds each side's proposal (source
 * 'transfer'): the other account against the row's own, no moms.
 *
 * Withheld when either row
 *   - is booked, ignored or private (it is then no open row), or still points
 *     at a verifikat that is not posted;
 *   - carries a match: an invoice, a supplier invoice, a ROT/RUT payout, a
 *     verifikat (carriesStrongerMatch);
 *   - has an underlag, or an open inbox document names it as its payment;
 *   - pays Skatteverket, is a sale Stripe made as the seller, or is money
 *     already booked on a clearing account (a clearing proposal).
 *
 * A proposal only. It always opens a review (booksWithoutReview books no
 * 'transfer'), and the transfer is booked once: booking either row links the
 * other's row to the same verifikat (linkOtherAccountRows,
 * lib/reconciliation/voucher-bank-link.ts), or leaves it as a suggestion when
 * the dates differ. That row is then matched or booked, so it has no pair
 * here, and the booking guard refuses a second verifikat for it
 * (detectLedgerDuplicateVoucher's second leg), also in a batch that holds both
 * rows (flagSecondLegs).
 */

/** The columns a row of the pair is judged by, and a clearing proposer reads. */
type OpenRow = Pick<
  Transaction,
  | 'id'
  | 'date'
  | 'amount'
  | 'currency'
  | 'cash_account_id'
  | 'description'
  | 'original_description'
  | 'merchant_name'
  | 'transaction_method'
  | 'counterparty_iban'
  | 'counterparty_account'
  | 'stripe_managed_payments'
  | 'document_id'
  | 'journal_entry_id'
  | 'is_ignored'
  | 'is_business'
  | 'invoice_id'
  | 'supplier_invoice_id'
  | 'potential_invoice_id'
  | 'potential_supplier_invoice_id'
  | 'potential_rot_rut_payout_request_id'
  | 'potential_journal_entry_id'
>

/** Distinct amounts per read: both signs of each go in the GET query string, under 3 KB of it. */
const AMOUNTS_PER_READ = 100

/** What PostgREST answers at most. A read that reaches it may miss a rival, so it proves no pair. */
const ROWS_PER_READ = 1000

/**
 * How often a pair was booked as the transfer it looks like: nine in ten when
 * the two rows are dated the same day, two in three a day apart.
 */
const SAME_DAY_CONFIDENCE = 0.9
const DAY_APART_CONFIDENCE = 0.65

/** Whether nothing on the row itself says it is something else than a transfer (see the top). */
function mayBeOwnTransfer(tx: OpenRow): boolean {
  if (!tx.cash_account_id || !isKronorCurrency(tx.currency) || roundOre(Number(tx.amount)) === 0) return false
  if (tx.journal_entry_id || tx.is_ignored || tx.is_business === false) return false
  return !tx.document_id && !carriesStrongerMatch(tx) && !isSkatteverketPayment(tx, null) && !isManagedPaymentsRow(tx)
}

/**
 * The company's open rows that could be the other side of one of `asked`, or
 * rival it: both signs of their amounts, from two reaches before the first to
 * two after the last (a partner's own other side may lie one more reach
 * away), on every account. One read for up to AMOUNTS_PER_READ amounts,
 * whatever the number of rows asked about.
 */
async function readOpenRows(supabase: SupabaseClient, companyId: string, asked: readonly OpenRow[]): Promise<OpenRow[]> {
  const amounts = [...new Set(asked.map((tx) => roundOre(Math.abs(Number(tx.amount)))))]
  const dates = asked.map((tx) => tx.date).sort()
  const from = addDaysIso(dates[0], -2 * OWN_TRANSFER_DAYS_APART)
  const to = addDaysIso(dates[dates.length - 1], 2 * OWN_TRANSFER_DAYS_APART)
  const slices = await Promise.all(
    chunk(amounts, AMOUNTS_PER_READ).map(async (slice) => {
      const { data, error } = await supabase
        .from('open_bank_rows')
        .select(
          'id, date, amount, currency, cash_account_id, description, original_description, merchant_name, transaction_method, counterparty_iban, counterparty_account, stripe_managed_payments, document_id, journal_entry_id, is_ignored, is_business, invoice_id, supplier_invoice_id, potential_invoice_id, potential_supplier_invoice_id, potential_rot_rut_payout_request_id, potential_journal_entry_id',
        )
        .eq('company_id', companyId)
        .in('amount', slice.flatMap((amount) => [amount, -amount]))
        .gte('date', from)
        .lte('date', to)
        .order('id', { ascending: true })
        .limit(ROWS_PER_READ)
      if (error) throw new Error(`open rows read failed: ${error.message}`)
      const rows = (data ?? []) as OpenRow[]
      return rows.length < ROWS_PER_READ ? rows : []
    }),
  )
  return slices.flat()
}

/** The rows among `ids` an inbox document is matched to, or an open one names as its payment. */
async function rowsWithInboxDocument(supabase: SupabaseClient, companyId: string, ids: readonly string[]): Promise<Set<string>> {
  const [matched, named] = await Promise.all([
    readInSlices<{ matched_transaction_id: string }>(ids, (slice) =>
      supabase
        .from('invoice_inbox_items')
        .select('matched_transaction_id')
        .eq('company_id', companyId)
        .in('matched_transaction_id', slice),
    ),
    readInSlices<{ bank_match_transaction_id: string }>(ids, (slice) =>
      whereInboxItemOpen(
        supabase
          .from('invoice_inbox_items')
          .select('bank_match_transaction_id')
          .eq('company_id', companyId)
          .in('bank_match_transaction_id', slice),
      ),
    ),
  ])
  const error = matched.error ?? named.error
  if (error) throw new Error(`inbox documents read failed: ${error.message}`)
  return new Set([
    ...matched.data.map((item) => item.matched_transaction_id),
    ...named.data.map((item) => item.bank_match_transaction_id),
  ])
}

/** The proposal for `tx`, one side of a transfer whose other side is `partner` on `account`. */
export function ownTransferProposal(
  tx: Pick<Transaction, 'amount' | 'date'>,
  partner: Pick<Transaction, 'id' | 'date'>,
  account: Pick<TransferAccount, 'ledger' | 'name'>,
): BookingProposal {
  const pair: OwnTransferPair = {
    transaction_id: partner.id,
    date: partner.date,
    account: account.ledger,
    account_name: account.name || null,
    way: tx.amount < 0 ? 'to' : 'from',
  }
  return {
    ...accountProposal({
      id: `transfer:${account.ledger}`,
      source: 'transfer',
      account: account.ledger,
      label: 'Överföring mellan egna konton',
      category: tx.amount < 0 ? 'expense_other' : 'income_other',
      vat_treatment: 'exempt',
      amount: tx.amount,
      confidence: daysBetweenIso(tx.date, partner.date) === 0 ? SAME_DAY_CONFIDENCE : DAY_APART_CONFIDENCE,
      description: ownTransferReasonSv(pair),
    }),
    name_en: 'Transfer between own accounts',
    requires_review: true,
    transfer_pair: pair,
  }
}

/** What the caller reads for its other rules too. */
export interface OwnTransferReads {
  /** The company's own accounts, read once for every rule that asks. */
  readTopology: () => Promise<CounterLegTopology | null>
  /** The clearing proposals of the rows, by id (proposeClearings). */
  clearingsOf: (rows: readonly Transaction[]) => Promise<ReadonlyMap<string, BookingProposal>>
}

/**
 * The transfer proposal of each of `transactions` that has one, by id. A
 * company with fewer than two accounts to move money between costs the one
 * read of its accounts, and one with no row to ask about costs nothing.
 * Throws on a failed read. A row among `transactions` that a clearing
 * proposal leads is the caller's to leave out, on either side of a pair: it
 * has those proposals, and only a partner not asked about is looked up here.
 */
export async function loadOwnTransferProposals(
  supabase: SupabaseClient,
  companyId: string,
  transactions: readonly Transaction[],
  reads: OwnTransferReads,
): Promise<Map<string, BookingProposal>> {
  const out = new Map<string, BookingProposal>()
  const candidates = transactions.filter(mayBeOwnTransfer)
  if (candidates.length === 0) return out
  const accounts = (await reads.readTopology())?.transferAccounts
  if (!accounts || accounts.size < 2) return out
  const asked = candidates.filter((tx) => accounts.has(tx.cash_account_id!))
  if (asked.length === 0) return out

  const openRows = await readOpenRows(supabase, companyId, asked)
  const paired = asked.flatMap((tx) => {
    const partner = ownTransferPartner(tx, openRows, accounts)
    return partner && mayBeOwnTransfer(partner) ? [{ tx, partner }] : []
  })
  // A side that only the company's own OCR says is a payment to Skatteverket, asked for the pairs found.
  const ownOcr = await ownSkattekontoOcrFor(supabase, companyId, paired.flatMap((p) => [p.tx, p.partner]))
  const pairs = paired.filter((p) => !isSkatteverketPayment(p.tx, ownOcr) && !isSkatteverketPayment(p.partner, ownOcr))
  if (pairs.length === 0) return out

  const known = new Set(transactions.map((tx) => tx.id))
  const unasked = [...new Map(pairs.filter((p) => !known.has(p.partner.id)).map((p) => [p.partner.id, p.partner])).values()]
  const [documented, clearings] = await Promise.all([
    rowsWithInboxDocument(supabase, companyId, [...new Set(pairs.flatMap((p) => [p.tx.id, p.partner.id]))]),
    // OpenRow holds every column a clearing judges a row by (clearingCandidate, ClearingBankRow).
    unasked.length > 0 ? reads.clearingsOf(unasked as Transaction[]) : new Map<string, BookingProposal>(),
  ])
  for (const { tx, partner } of pairs) {
    if (documented.has(tx.id) || documented.has(partner.id) || clearings.has(partner.id)) continue
    out.set(tx.id, ownTransferProposal(tx, partner, accounts.get(partner.cash_account_id!)!))
  }
  return out
}

/**
 * The company's own word on the row: a rule of its own, a learned counterpart
 * a person confirmed or whose invoices the row may pay (clears_invoices), its
 * last booking, its saved memory.
 */
function isCompanysWord(p: BookingProposal): boolean {
  if (p.source === 'rule') return !!p.rule_own
  if (p.source === 'counterparty') {
    if (p.contested) return false
    return !!p.clears_invoices || (!p.rule_import_unconfirmed && (p.rule_mode === 'propose' || p.rule_mode === 'auto'))
  }
  return p.source === 'precedent' || p.source === 'memory'
}

/**
 * Where the transfer goes among the row's proposals: after the company's own
 * word (isCompanysWord), ahead of the assistant, the catalog and a
 * counterpart no person has confirmed. Not added when the company's own word
 * already books the same transfer.
 */
export function leadWithOwnTransfer(list: BookingProposal[], transfer: BookingProposal): BookingProposal[] {
  if (list.some((p) => isCompanysWord(p) && businessAccount(p) === transfer.transfer_account)) return list
  const after = list.findLastIndex(isCompanysWord) + 1
  return [...list.slice(0, after), transfer, ...list.slice(after)]
}
