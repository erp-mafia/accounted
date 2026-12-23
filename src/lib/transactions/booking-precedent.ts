import type { SupabaseClient } from '@supabase/supabase-js'
import {
  calculateConfidence,
  isRoutineVoucherText,
  namesCounterparty,
  normalizeCounterpartyName,
  verifikatTemplateShape,
} from '@/lib/bookkeeping/counterparty-templates'
import { BANK_LEG_PLACEHOLDER, isCashLedger } from '@/lib/bookkeeping/bank-leg'
import { formatAccountWithName, getAccountName } from '@/lib/bookkeeping/client-account-names'
import { isKronorCurrency } from '@/lib/bookkeeping/currency-utils'
import { clearsAnInvoice } from '@/lib/bookkeeping/invoice-clearing'
import { accountProposal, categoryForAccount, type BookingProposal } from '@/lib/bookkeeping/proposal'
import { resolveSettlementAccount } from '@/lib/bookkeeping/settlement-account'
import { isSkatteverketPayment } from '@/lib/bookkeeping/skatteverket-payment'
import { ownSkattekontoOcrFor } from '@/lib/bookkeeping/own-skattekonto-ocr'
import { vatAccountNature, type BankRowNature } from '@/lib/bookkeeping/vat-entries'
import { isCardLedgerAccount } from '@/lib/cash-accounts/card-ledger'
import { loadCounterLegTopology } from '@/lib/cash-accounts/service'
import { addDaysIso, todayIsoStockholm } from '@/lib/dates/iso'
import type { Logger } from '@/lib/logger'
import { roundOre } from '@/lib/money'
import { ID_READ_CHUNK } from '@/lib/reconciliation/limits'
import { businessAccountsOfLines, carriesMomsLine } from '@/lib/suggestion-log/business-account'
import { readInvoiceVerifikat } from '@/lib/transactions/link-learning'
import { readBankLegHolders } from '@/lib/transactions/voucher-bank-leg'
import { chunk } from '@/lib/utils'
import type { EntityType, Transaction, TransactionCategory, VatTreatment } from '@/types'

/**
 * "As last time": how the company last booked a bank row of the same
 * counterparty, read from the posted verifikat, as a proposal for a row no
 * counterparty rule proposes for (proposeForTransactions, ./propose.ts, for
 * a company in BOOKING_PRECEDENT_COMPANY_IDS).
 *
 * Which earlier rows count is the database's answer (booking_precedents,
 * migration 20261123193100): the same counterparty key, booked by a posted
 * verifikat that is not a storno, dated within the window. What such a
 * booking says is read here, by the definitions the rest of the bank side
 * reads a verifikat by:
 *
 *   - the account is the only one of businessAccountsOfLines: neither a cash
 *     ledger, moms nor the row's own settlement ledger. A booking with none
 *     or several is passed over for the next most recent one. A basis pair
 *     and an öre line count here, unlike where a booking is graded
 *     (businessAccountOfLines): one account with its moms would not book
 *     them again as they were, and precedentLines below does;
 *   - the moms is none when the verifikat carries no moms line, otherwise
 *     what verifikatTemplateShape reads off it, the reading the counterparty
 *     templates are learned by: a rate, or reverse charge. A booking whose
 *     moms that reading cannot state as one treatment on the same account is
 *     passed over.
 *
 * A verifikat that clears a receivable or a payable settles an invoice: it
 * says how a debt was paid, not how the counterparty is booked, and is
 * passed over like one with several business accounts (clearsAnInvoice, the
 * rule the bank-link learner refuses a verifikat by).
 *
 * Only earlier rows where the money moved the same way as on the row count:
 * money in from a counterparty that was only ever paid is not "as last time".
 *
 * The proposal is one account against the bank with that moms. It is no
 * rule: source 'precedent' never books without a review
 * (./direct-booking.ts), however many earlier bookings agree.
 *
 * A booking no one account states (pension with särskild löneskatt: 7412
 * with 7533 and 2514) is proposed as its own lines instead, for a row of the
 * same amount: precedentLines below. One that only moved money between two of
 * the company's own accounts (19xx) has no business account at all, and is
 * proposed as that transfer: precedentTransferProposal, last in this file.
 */

/** How far back an earlier booking counts, in days of the bank row's date. */
export const PRECEDENT_WINDOW_DAYS = 365

/**
 * The earlier bookings read per counterparty, newest first. The count a
 * proposal carries (seen_count) is taken among these, so it never exceeds it.
 */
export const PRECEDENT_BOOKINGS_READ = 20

export interface PrecedentLine {
  account: string
  debit: number
  credit: number
}

/** One earlier booked bank row of the counterparty, as booking_precedents answers it. */
export interface PrecedentBooking {
  transaction_id: string
  date: string
  amount: number
  journal_entry_id: string
  /** The ledger account of the earlier row's own cash account, when it had one. */
  settlement_ledger: string | null
  lines: PrecedentLine[]
}

interface PrecedentAnswer {
  names?: Record<string, string> | null
  bookings?: Record<string, PrecedentBooking[]> | null
}

type RowText = Pick<Transaction, 'amount' | 'merchant_name' | 'original_description' | 'description'> &
  Partial<Pick<Transaction, 'counterparty_account'>>

/**
 * The text a row's counterparty is read from, as the counterparty templates
 * read it (findCounterpartyTemplatesBatch): the merchant name, else the
 * bank's original description, else the description. Null for a text that
 * names no one or a key shorter than two characters.
 */
export function counterpartyText(tx: RowText): string | null {
  const text = tx.merchant_name || tx.original_description || tx.description
  if (!text || !namesCounterparty(text)) return null
  return normalizeCounterpartyName(text).length < 2 ? null : text
}

/**
 * The text a row's earlier bookings are looked up by (counterpartyText). Null
 * too for a payment to Skatteverket (`ownOcr` as isSkatteverketPayment takes
 * it), which books on the skattekonto by rule and never by habit.
 */
export function precedentText(tx: RowText, ownOcr: string | null): string | null {
  return isSkatteverketPayment(tx, ownOcr) ? null : counterpartyText(tx)
}

/**
 * The earlier bookings of each row's counterparty, newest first, never the
 * row itself: one database call for all the rows, after the company's own OCR
 * where a row needs it and the caller has not read it (`ownOcr`,
 * ownSkattekontoOcrFor). A row without a text to look for, or whose
 * counterparty was never booked in the window, has no entry.
 */
export async function loadBookingPrecedents(
  supabase: SupabaseClient,
  companyId: string,
  transactions: ReadonlyArray<Pick<Transaction, 'id'> & RowText>,
  today: string = todayIsoStockholm(),
  ownOcr?: string | null,
): Promise<Map<string, PrecedentBooking[]>> {
  const out = new Map<string, PrecedentBooking[]>()
  const texts = new Map<string, string>()
  const ocr = await ownSkattekontoOcrFor(supabase, companyId, transactions, ownOcr)
  for (const tx of transactions) {
    const text = precedentText(tx, ocr)
    if (text) texts.set(tx.id, text)
  }
  if (texts.size === 0) return out

  const { data, error } = await supabase.rpc('booking_precedents', {
    p_company_id: companyId,
    p_names: [...new Set(texts.values())],
    p_from_date: addDaysIso(today, -PRECEDENT_WINDOW_DAYS),
    p_per_counterparty: PRECEDENT_BOOKINGS_READ,
  })
  if (error) throw new Error(`booking precedents read failed: ${error.message}`)

  const answer = (data ?? {}) as PrecedentAnswer
  for (const [id, text] of texts) {
    const key = answer.names?.[text]
    const bookings = key ? (answer.bookings?.[key] ?? []).filter((b) => b.transaction_id !== id) : []
    if (bookings.length > 0) out.set(id, bookings)
  }
  return out
}

/** What one earlier booking booked: the account, its moms, and what kind of booking the moms says it was. */
export interface BookedAs {
  account: string
  vat_treatment: VatTreatment
  /** A purchase's or a sale's moms; null when the booking carried none. */
  nature: BankRowNature | null
}

const READABLE_TREATMENTS: ReadonlySet<string> = new Set(['standard_25', 'reduced_12', 'reduced_6', 'reverse_charge'])

/**
 * The account and moms of one earlier booking, or null when its lines do not
 * say one of each (see the file header).
 */
export function bookedAs(booking: Pick<PrecedentBooking, 'lines' | 'settlement_ledger'>): BookedAs | null {
  if (clearsAnInvoice(booking.lines.map((line) => line.account))) return null
  const ledgers = booking.settlement_ledger ? [booking.settlement_ledger] : []
  const accounts = businessAccountsOfLines(booking.lines, ledgers)
  if (accounts.length !== 1) return null
  const account = accounts[0]
  if (!carriesMomsLine(booking.lines)) {
    return { account, vat_treatment: 'exempt', nature: null }
  }

  // A row on a card or another non-19xx ledger of its own is read with the
  // bank placeholder on its bank leg, as the bank-link learner reads it.
  const shape = verifikatTemplateShape(
    booking.lines.map((line) => ({
      account: ledgers.includes(line.account) && !isCashLedger(line.account) ? BANK_LEG_PLACEHOLDER : line.account,
      amount: roundOre((Number(line.debit) || 0) - (Number(line.credit) || 0)),
    })),
  )
  if (!shape || shape.linePattern) return null
  if (shape.debitAccount !== account && shape.creditAccount !== account) return null
  if (!shape.vatTreatment || !READABLE_TREATMENTS.has(shape.vatTreatment)) return null
  return { account, vat_treatment: shape.vatTreatment as VatTreatment, nature: vatAccountNature(shape.vatAccount) }
}

/**
 * The proposal for a row from the earlier bookings of its counterparty
 * (newest first, as loadBookingPrecedents answers them), or null when none
 * of them says how to book it. The newest readable booking where the money
 * moved the same way decides; seen_count is how many of the readable ones
 * booked the same account with the same moms, itself included.
 */
export function precedentProposal(
  tx: Pick<Transaction, 'id' | 'amount'>,
  bookings: readonly PrecedentBooking[],
  entityType?: EntityType,
): BookingProposal | null {
  const read = sameWayBookings(tx, bookings).map(bookedAs).filter((b): b is BookedAs => b !== null)
  // Reverse charge is a purchase's: on money in the engine books no set, so
  // the row would not be booked as it was.
  const last = read.find((b) => !(b.vat_treatment === 'reverse_charge' && tx.amount > 0))
  if (!last) return null

  const agree = read.filter((b) => b.account === last.account && b.vat_treatment === last.vat_treatment).length
  const times = `${agree} ${agree === 1 ? 'gång' : 'gånger'}`
  return {
    ...accountProposal({
      id: `precedent:${last.account}`,
      source: 'precedent',
      account: last.account,
      label: getAccountName(last.account),
      category: precedentCategory(last, tx.amount, entityType),
      vat_treatment: last.vat_treatment,
      amount: tx.amount,
      confidence: calculateConfidence(agree),
      description: `Som förra gången: bokförd så ${times} tidigare`,
    }),
    requires_review: true,
    seen_count: agree,
  }
}

/** The earlier bookings of the row's counterparty where the money moved the same way, newest first. */
function sameWayBookings(
  tx: Pick<Transaction, 'id' | 'amount'>,
  bookings: readonly PrecedentBooking[],
): PrecedentBooking[] {
  if (tx.amount === 0) return []
  return bookings.filter((b) => b.transaction_id !== tx.id && Math.sign(Number(b.amount)) === Math.sign(tx.amount))
}

/**
 * The category the booking is made under: it decides which side the account
 * and its moms take (lib/bookkeeping/category-mapping.ts). The moms says
 * whether the earlier booking was a purchase or a sale; without moms the
 * row's own direction does, which books the same lines either way. The
 * account's own category is kept when it is of that kind.
 */
function precedentCategory(last: BookedAs, amount: number, entityType?: EntityType): TransactionCategory {
  const nature: BankRowNature = last.nature ?? (amount < 0 ? 'expense' : 'income')
  const own = categoryForAccount(last.account, entityType)
  if (own.startsWith(`${nature}_`)) return own
  return nature === 'expense' ? 'expense_other' : 'income_other'
}

// ---------------------------------------------------------------------------
// As last time, on several lines
// ---------------------------------------------------------------------------

/**
 * The verifikat a bank row's own booking is replayed from: one a person or an
 * agent made (manual: a voucher created and linked, a bulk booking's lines),
 * an import's, or a categorized bank row's. A salary run's, an invoice's or
 * another flow's verifikat replayed on the next bank row would book its cost
 * a second time when that flow books the next one.
 */
const LINE_REPLAY_SOURCES: ReadonlySet<string> = new Set(['manual', 'import', 'bank_transaction'])

/**
 * "As last time" on several lines: the lines of the verifikat that booked the
 * newest earlier row of the counterparty with the same amount, for a booking
 * no one account states (bookedAs passes it over), with the bank leg on the
 * row's own ledger. The amounts are the earlier ones, so it is offered only
 * for a row of the same amount.
 */
export interface PrecedentLines {
  journal_entry_id: string
  /** The earlier bank row that verifikat booked, and its date. */
  transaction_id: string
  date: string
  /** The verifikat's lines in its own order, the bank leg on this row's ledger. */
  lines: PrecedentLine[]
  /** This row's ledger: the account of the bank leg in `lines`. */
  bank_account: string
  /** How many of the earlier bookings of the same amount booked these same lines, itself included. */
  seen_count: number
}

/** What the books say of an earlier verifikat beyond its lines (loadPrecedentLines reads it). */
export interface PrecedentEvidence {
  /** source_type by verifikat id. */
  sources: ReadonlyMap<string, string>
  /** Verifikat an invoice, a supplier invoice or a payment of one points at. */
  invoiceVerifikat: ReadonlySet<string>
  /** Verifikat a bank row other than the one it booked holds too: a samlingsverifikat. */
  shared: ReadonlySet<string>
}

/** The earlier bookings of the row's counterparty that moved the same amount the same way, newest first. */
function sameAmountBookings(
  tx: Pick<Transaction, 'id' | 'amount'>,
  bookings: readonly PrecedentBooking[],
): PrecedentBooking[] {
  const amount = roundOre(tx.amount)
  if (amount === 0) return []
  return bookings.filter((b) => b.transaction_id !== tx.id && roundOre(Number(b.amount)) === amount)
}

/**
 * The booking's lines with its bank leg on `rowLedger`, or null when its bank
 * side is not that one earlier row: the lines on money ledgers (19xx, a
 * company card's ledger, or the earlier row's own settlement ledger) are all
 * on one account and move it by the row's amount. A transfer between own
 * accounts, a verifikat over a bank row and a card row, or a split row moves
 * them otherwise. Lines without an amount are left out; a line with both a
 * debit and a credit is no line a booking takes, and gives none.
 */
function replayLines(booking: PrecedentBooking, rowLedger: string): PrecedentLine[] | null {
  const isMoney = (account: string) =>
    isCashLedger(account) || isCardLedgerAccount(account) || account === booking.settlement_ledger
  const lines = booking.lines
    .map((l) => ({ account: String(l.account), debit: roundOre(Number(l.debit) || 0), credit: roundOre(Number(l.credit) || 0) }))
    .filter((l) => l.debit !== 0 || l.credit !== 0)
  if (lines.some((l) => l.debit !== 0 && l.credit !== 0)) return null
  const money = lines.filter((l) => isMoney(l.account))
  if (new Set(money.map((l) => l.account)).size !== 1) return null
  const net = roundOre(money.reduce((sum, l) => sum + l.debit - l.credit, 0))
  if (net !== roundOre(Number(booking.amount))) return null
  return lines.map((l) => (isMoney(l.account) ? { ...l, account: rowLedger } : l))
}

function linesKey(lines: readonly PrecedentLine[]): string {
  return lines
    .map((l) => `${l.account}:${l.debit}:${l.credit}`)
    .sort()
    .join('|')
}

/**
 * The newest earlier booking of the same amount when its lines could be
 * replayed at all: not one account (bookedAs states that one), no invoice
 * settled on it, its bank side that one row. Read off the lines alone, so
 * the books are asked about nothing else for any other row.
 */
function decidingBooking(tx: Pick<Transaction, 'id' | 'amount'>, bookings: readonly PrecedentBooking[]): PrecedentBooking | null {
  const last = sameAmountBookings(tx, bookings)[0]
  if (!last) return null
  if (clearsAnInvoice(last.lines.map((l) => l.account))) return null
  if (bookedAs(last)) return null
  return replayLines(last, BANK_LEG_PLACEHOLDER) ? last : null
}

/** Whether the books let a booking's verifikat be replayed: made by a person, an agent or an import, held by its row alone, no invoice's. */
function replayable(booking: PrecedentBooking, evidence: PrecedentEvidence): boolean {
  const id = booking.journal_entry_id
  return (
    LINE_REPLAY_SOURCES.has(evidence.sources.get(id) ?? '') &&
    !evidence.invoiceVerifikat.has(id) &&
    !evidence.shared.has(id) &&
    !clearsAnInvoice(booking.lines.map((l) => l.account))
  )
}

/**
 * The earlier verifikat's lines for the row, or null. The newest earlier
 * booking of the same amount decides, and only it: when one account states
 * it (bookedAs: the one-account precedent's), when it settles an invoice or
 * an invoice points at it, when a flow other than a person, an agent or an
 * import made it (LINE_REPLAY_SOURCES), when another bank row holds it too,
 * or when its bank side is not that one row, there is none, since the
 * company books that amount some other way now. seen_count counts the
 * earlier same-amount bookings the same rules let through with the same
 * lines.
 *
 * Not a BookingProposal: the categorize door books one account against the
 * bank, so no row in the app offers it. The MCP suggestion tool hands it to
 * an agent as the arguments of gnubok_bulk_book_transactions, which stages
 * it for a review: never booked by one click.
 */
export function precedentLines(
  tx: Pick<Transaction, 'id' | 'amount'>,
  bookings: readonly PrecedentBooking[],
  rowLedger: string,
  evidence: PrecedentEvidence,
): PrecedentLines | null {
  const last = decidingBooking(tx, bookings)
  if (!last || !replayable(last, evidence)) return null
  const lines = replayLines(last, rowLedger)
  if (!lines) return null

  const key = linesKey(lines)
  const seen = sameAmountBookings(tx, bookings).filter((b) => {
    const replay = replayable(b, evidence) ? replayLines(b, rowLedger) : null
    return replay !== null && linesKey(replay) === key
  }).length
  return {
    journal_entry_id: last.journal_entry_id,
    transaction_id: last.transaction_id,
    date: last.date,
    lines,
    bank_account: rowLedger,
    seen_count: seen,
  }
}

type LinesRow = Pick<Transaction, 'id' | 'amount' | 'currency' | 'cash_account_id' | 'merchant_name' | 'original_description' | 'description'> &
  Partial<Pick<Transaction, 'counterparty_account'>>

/**
 * precedentLines for each kronor row whose newest earlier booking of the
 * same amount could be replayed (`precedents`, as loadBookingPrecedents
 * answers them), never for a bookkeeping routine's text ("Lön", "Moms": the
 * bank-link learner skips them by the same list). For those rows only: the
 * source of their same-amount verifikat, the invoices pointing at them, the
 * bank rows holding them, and each cash account's ledger. Throws on a failed
 * read, like loadBookingPrecedents.
 */
export async function loadPrecedentLines(
  supabase: SupabaseClient,
  companyId: string,
  transactions: ReadonlyArray<LinesRow>,
  precedents: ReadonlyMap<string, readonly PrecedentBooking[]>,
  log: Logger,
): Promise<Map<string, PrecedentLines>> {
  const out = new Map<string, PrecedentLines>()
  const rows = transactions.flatMap((tx) => {
    // Bulk booking takes kronor rows only.
    if (!isKronorCurrency(tx.currency)) return []
    // A payment to Skatteverket has no entry in `precedents` (loadBookingPrecedents).
    const text = counterpartyText(tx)
    if (!text || isRoutineVoucherText(normalizeCounterpartyName(text))) return []
    const bookings = precedents.get(tx.id) ?? []
    return decidingBooking(tx, bookings) ? [{ tx, bookings, same: sameAmountBookings(tx, bookings) }] : []
  })
  if (rows.length === 0) return out

  const owner = new Map(rows.flatMap((r) => r.same.map((b) => [b.journal_entry_id, b.transaction_id] as const)))
  const ids = [...owner.keys()]
  const sources = new Map<string, string>()
  for (const part of chunk(ids, ID_READ_CHUNK)) {
    const { data, error } = await supabase.from('journal_entries').select('id, source_type').eq('company_id', companyId).in('id', part)
    if (error) throw new Error(`precedent verifikat read failed: ${error.message}`)
    for (const e of (data ?? []) as Array<{ id: string; source_type: string }>) sources.set(e.id, e.source_type)
  }
  const [invoiceVerifikat, holders] = await Promise.all([
    readInvoiceVerifikat(supabase, companyId, ids),
    readBankLegHolders(supabase, companyId, ids),
  ])
  if (!holders.ok) throw new Error('precedent verifikat holders read failed')
  const shared = new Set(
    ids.filter((id) => (holders.holders.get(id) ?? []).some((holder) => holder.transactionId !== owner.get(id))),
  )

  const ledgers = await readRowLedgers(supabase, companyId, rows.map((r) => r.tx), log)
  for (const { tx, bookings } of rows) {
    const replay = precedentLines(tx, bookings, ledgers.get(tx.cash_account_id ?? null)!, { sources, invoiceVerifikat, shared })
    if (replay) out.set(tx.id, replay)
  }
  return out
}

/** The ledger each row settles on, by its cash account (null for a row without one). */
async function readRowLedgers(
  supabase: SupabaseClient,
  companyId: string,
  transactions: ReadonlyArray<Pick<Transaction, 'cash_account_id'>>,
  log: Logger,
): Promise<Map<string | null, string>> {
  const cashAccounts = [...new Set(transactions.map((tx) => tx.cash_account_id ?? null))]
  return new Map(
    await Promise.all(
      cashAccounts.map(async (id) => [id, await resolveSettlementAccount(supabase, companyId, id, log)] as const),
    ),
  )
}

// ---------------------------------------------------------------------------
// As last time, between two own accounts
// ---------------------------------------------------------------------------

/**
 * The two ledgers an earlier verifikat moved money between, when it booked
 * nothing but that move between two of the company's own cash ledgers
 * (19xx): the earlier row's own, and the other one. Null for anything else.
 * A bank charge or an exchange difference beside the move is something else:
 * one account against the bank cannot carry it.
 */
function transferOf(booking: PrecedentBooking): { own: string; other: string } | null {
  const net = new Map<string, number>()
  for (const l of booking.lines) {
    const account = String(l.account)
    net.set(account, roundOre((net.get(account) ?? 0) + (Number(l.debit) || 0) - (Number(l.credit) || 0)))
  }
  const ledgers = [...net.keys()]
  if (ledgers.length !== 2 || !ledgers.every(isCashLedger)) return null
  const way = Math.sign(Number(booking.amount))
  const own = ledgers.find((a) => Math.sign(net.get(a)!) === way)
  const other = ledgers.find((a) => Math.sign(net.get(a)!) === -way)
  if (way === 0 || !own || !other) return null
  return { own, other }
}

/**
 * "As last time" for a transfer between two of the company's own accounts:
 * the other account, when the newest earlier booking of the counterparty on
 * this row's ledger, in the same direction, was such a transfer. Only that
 * booking decides: when the company has booked the text on something else
 * since, the row may be that. The amount is the row's own, since a transfer
 * of any size is booked on the same two accounts.
 *
 * Unlike precedentLines it takes a bookkeeping routine's text ("Moms", the
 * money set aside on a savings account): what it repeats is the move between
 * own accounts, which books no cost and no moms.
 */
export function precedentTransferProposal(
  tx: Pick<Transaction, 'id' | 'amount'>,
  bookings: readonly PrecedentBooking[],
  rowLedger: string,
): BookingProposal | null {
  const earlier = sameWayBookings(tx, bookings).filter((b) => (b.settlement_ledger ?? rowLedger) === rowLedger)
  const transfers = earlier.map(transferOf)
  const last = transfers[0]
  if (!last || last.own !== rowLedger) return null

  const agree = transfers.filter((t) => t?.own === last.own && t.other === last.other).length
  const name = formatAccountWithName(last.other)
  return {
    ...accountProposal({
      id: `precedent:${last.other}`,
      source: 'precedent',
      account: last.other,
      label: tx.amount < 0 ? `Överföring till ${name}` : `Överföring från ${name}`,
      category: tx.amount < 0 ? 'expense_other' : 'income_other',
      vat_treatment: 'exempt',
      amount: tx.amount,
      confidence: calculateConfidence(agree),
      description: `Som förra gången: bokförd så ${agree} ${agree === 1 ? 'gång' : 'gånger'} tidigare`,
    }),
    requires_review: true,
    seen_count: agree,
  }
}

/**
 * precedentTransferProposal for each kronor row with an earlier transfer
 * among its counterparty's bookings (`precedents`, as loadBookingPrecedents
 * answers them). Never to or from an account in another currency: the two
 * banks' amounts differ, and the difference is the person's to book. Never
 * against a ledger the booking would refuse: a twin of the row's own account,
 * or one a reconnected bank account left behind (guardCounterLegs,
 * lib/cash-accounts/service.ts). Throws on a failed read, like
 * loadBookingPrecedents.
 */
export async function loadPrecedentTransfers(
  supabase: SupabaseClient,
  companyId: string,
  transactions: ReadonlyArray<Pick<Transaction, 'id' | 'amount' | 'currency' | 'cash_account_id'>>,
  precedents: ReadonlyMap<string, readonly PrecedentBooking[]>,
  log: Logger,
): Promise<Map<string, BookingProposal>> {
  const out = new Map<string, BookingProposal>()
  const rows = transactions.filter(
    (tx) => isKronorCurrency(tx.currency) && sameWayBookings(tx, precedents.get(tx.id) ?? []).some((b) => transferOf(b) !== null),
  )
  if (rows.length === 0) return out

  const [ledgers, topology] = await Promise.all([
    readRowLedgers(supabase, companyId, rows, log),
    loadCounterLegTopology(supabase, companyId),
  ])
  for (const tx of rows) {
    const proposal = precedentTransferProposal(tx, precedents.get(tx.id) ?? [], ledgers.get(tx.cash_account_id ?? null)!)
    const account = proposal?.transfer_account
    if (!proposal || !account) continue
    if (topology?.foreignLedgers.has(account) || topology?.orphaned.has(account)) continue
    if (topology?.contextFor(tx.cash_account_id).twins.has(account)) continue
    out.set(tx.id, proposal)
  }
  return out
}
