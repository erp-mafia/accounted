/**
 * Attaching Bankgirot's deposit specification (a BG Max file) to the bank
 * rows that are the deposits, crm#1170.
 *
 * A bank feed shows a bankgiro deposit as one row with no payer and no OCR
 * ("Bankgiro inbetalning", "BG 123-4567 00012"). Each deposit in the BG Max
 * file (lib/import/bgmax/parser.ts) is exactly one such row: the same
 * receiving bankgiro, the same total, booked on Bankgirot's payment date.
 * Its payments become the row's split (bank_transaction_parts) through the
 * one split write path (applyTransactionSplit), so every payment gets the
 * open customer invoice its OCR, invoice number or payer names, and a row
 * whose payments all resolved is offered to the batch allocation
 * (match_batch_allocate) in one go, exactly as an Open Payments split is.
 *
 * The file never creates a bank row and never changes one's amount, date or
 * text: a deposit with no stored row stays out and is reported, and the same
 * file uploaded again after the next bank sync attaches it. A re-import is
 * idempotent: a split always replaces the row's previous one.
 *
 * Which row is the deposit, in order of evidence:
 *   - the amount is the deposit's to the öre, the currency the deposit's;
 *   - the row is a Bankgirot deposit: readGiroCounterparty reads it as a
 *     deposit through the file's own bankgiro, or its text says bankgiro
 *     ("Bankgiro inbetalning", "BANKGIRO INBET", "Insättning Bankgirot") or
 *     Autogiro (an Autogiro deposit, src/lib/invoices/autogiro, is credited
 *     through the same bankgiro) without naming another giro; a row read as
 *     another bankgiro is never it;
 *   - the booking date is the payment date, or within DATE_WINDOW_DAYS of it;
 *   - the deposit serial number, when the bank prints it on the row, equals
 *     the file's.
 * The closest row wins. Rows that are equally close are told apart by what
 * they say themselves: a row that carries a reference of the deposit, or
 * names one of its payers, is that deposit's. Rows that say the same thing,
 * no more of them than there are deposits that look the same, are paired in
 * order: nothing distinguishes them, so each is one of those deposits. Any
 * other tie is ambiguous and left for the person: a wrong split would
 * suggest the wrong customer's invoices.
 *
 * A deposit left without a row by all that is then offered the rows that say
 * bankgiro as their reference only (BY_REFERENCE). They come last, so they
 * never change which row another deposit gets, and a row that could as well
 * be another of the deposits left goes to neither.
 *
 * The bank's own notification (camt.054, lib/import/camt054/parser.ts)
 * brings the same thing by the same road: each booked credit entry is a
 * deposit with its payments. An entry is the booking itself, on the account
 * the notification names, so it is stricter on the date and has one more
 * piece of evidence and one more refusal:
 *   - the row is dated the entry's booking date or its value date; the
 *     window is for Bankgirot's payment date, which a bank may book later;
 *   - a row on that account is the entry even when its text says nothing of
 *     bankgiro (the notification may name no bankgiro at all);
 *   - a row on another account is never it.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import {
  autoBookCustomerPayment,
  autoBookSplitDeposit,
  exactReferenceSplitAllocations,
  invoiceNamedExactly,
  readCustomerPaymentAutoBook,
} from '@/lib/invoices/customer-payment-auto-book'
import { loadInvoiceMatchPool } from '@/lib/invoices/invoice-matching'
import { createLogger } from '@/lib/logger'
import { logMatchEvent } from '@/lib/invoices/match-log'
import { amountToOre } from '@/lib/transactions/external-id'
import { BARE_DEPOSIT_PHRASE, giroKey, readGiroCounterparty, type GiroRegister, type GiroRow } from '@/lib/transactions/giro-counterparty'
import { loadGiroRegister } from '@/lib/transactions/giro-register'
import { applyTransactionSplit } from '@/lib/transactions/parts-apply'
import { isFileAccount, type FileAccountCandidate } from '@/lib/cash-accounts/file-account'
import type { BankFileAccountIdentity } from '@/lib/import/bank-file/types'
import type { BankTransactionPart, BankTransactionPartInput, Transaction } from '@/types'
import type { BgMaxDeposit, BgMaxPayment } from './parser'

/** How far a bank's booking date may sit from Bankgirot's payment date (a weekend, a late booking). */
export const DATE_WINDOW_DAYS = 3

type StoredPart = Pick<BankTransactionPart, 'provider_part_id' | 'amount' | 'reference' | 'counterparty_name'>

/** The stored row fields the attachment reads. */
export type DepositRow = GiroRow &
  Pick<
    Transaction,
    | 'id'
    | 'date'
    | 'currency'
    | 'cash_account_id'
    | 'journal_entry_id'
    | 'invoice_id'
    | 'supplier_invoice_id'
    | 'is_ignored'
    | 'potential_invoice_id'
    | 'potential_journal_entry_id'
    | 'potential_match_method'
  > & {
    /** The payments the row already carries, from an earlier specification or from the bank. */
    parts?: ReadonlyArray<StoredPart> | null
  }

/**
 * A deposit as the attachment reads it. A BG Max deposit is one. So is a
 * booked credit entry of the bank's notification (camt.054), which may name
 * no bankgiro and says which account it was booked on.
 */
export type AttachableDeposit = Omit<BgMaxDeposit, 'bankgiro' | 'bank_account'> & {
  bankgiro: string | null
  /**
   * True for an entry of the bank's own notification: `date` is the day the
   * bank booked the row. Left out for Bankgirot's payment date, which the
   * bank may book up to DATE_WINDOW_DAYS later.
   */
  booked?: boolean
  /** The value date, when the source gives one beside the booking date. */
  value_date?: string | null
  /** The bank account the source says the deposit was booked on. */
  account?: BankFileAccountIdentity | null
  /** True for a deposit we expect from our own debits: no file says that it arrived. */
  expected?: boolean
}

export type DepositMatch =
  /** `unconfirmed`: found by its reference and without the payment's OCR in its text, so a person confirms what it pays. */
  | { status: 'matched'; row: DepositRow; unconfirmed?: true }
  | { status: 'no_row' }
  | { status: 'ambiguous'; candidates: number }

/** One payment of the file as a part of the row's split. */
export function paymentToPart(payment: BgMaxPayment, currency: string): BankTransactionPartInput {
  return {
    amount: payment.amount,
    currency,
    counterparty_name: payment.payer_name,
    counterparty_org_number: payment.payer_org_number,
    counterparty_account: payment.payer_bankgiro,
    reference: payment.reference,
    // Further OCR references Bankgirot found for the payment: the payer named these invoices too.
    invoice_numbers: payment.extra_references.filter((r) => r !== payment.reference),
    message: payment.message,
    provider_part_id: payment.bgc_serial,
  }
}

// ── Which row is the deposit (pure) ─────────────────────────────────────

/** The bank's own words for a bankgiro deposit, where it prints no number or names the payer. */
const BANKGIRO_WORDING = /bank\s*giro|\bbg\b|bggirering|^bi\s+\d|autogiro/i

function bankText(row: GiroRow): string {
  return (row.original_description || row.description || '').trim()
}

/**
 * 'giro': read as a deposit through the file's bankgiro; 'worded': says
 * bankgiro, names no other giro; 'account': a row on the account the source
 * names, booked on the deposit's booking or value date.
 */
type Evidence = 'giro' | 'worded' | 'account'

const EVIDENCE_RANK: Record<Evidence, number> = { giro: 0, worded: 1, account: 2 }

/**
 * `accountIds`: the cash accounts that are the account the source names;
 * null when it names none, or none of the company's accounts is it.
 */
function depositEvidence(
  row: DepositRow,
  deposit: AttachableDeposit,
  register: GiroRegister,
  accountIds: ReadonlySet<string> | null,
): Evidence | null {
  const onAccount = accountIds !== null && row.cash_account_id != null && accountIds.has(row.cash_account_id)
  // The source says where the deposit was booked: a row on another account is not it.
  if (accountIds !== null && row.cash_account_id != null && !onAccount) return null

  const reading = readGiroCounterparty(row, register)
  if (reading) {
    if (reading.kind !== 'own_deposit') return null
    if (deposit.bankgiro) return giroKey(reading.giro) === giroKey(deposit.bankgiro) ? 'giro' : null
    // The source names no bankgiro: the row is a deposit through one of the company's own.
    return 'worded'
  }
  if (BANKGIRO_WORDING.test(bankText(row))) return 'worded'
  return onAccount && (row.date === deposit.date || row.date === deposit.value_date) ? 'account' : null
}

/** Whole days from a to b (YYYY-MM-DD). */
function dayDiff(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000)
}

/** The deposit serial number printed on the row ("BG 123-4567 00012"), when one equals the file's. */
function serialOnRow(row: GiroRow, serial: string | null): boolean {
  if (!serial) return false
  const wanted = Number(serial)
  return [...bankText(row).matchAll(/(?<![\d-])(\d{5})(?![\d-])/g)].some((m) => Number(m[1]) === wanted)
}

/** Lower is better: the serial on the row, then the date distance, then the giro read off the row. */
type Rank = readonly [number, number, number]

function compareRank(a: Rank, b: Rank): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
}

interface Candidate {
  row: DepositRow
  rank: Rank
}

function candidatesFor(
  deposit: AttachableDeposit,
  rows: readonly DepositRow[],
  evidenceOf: (row: DepositRow) => Evidence | null,
): Candidate[] {
  const ore = amountToOre(deposit.amount)
  const out: Candidate[] = []
  for (const row of rows) {
    if (amountToOre(row.amount) !== ore) continue
    if (row.currency && row.currency.toUpperCase() !== deposit.currency) continue
    const distance = Math.abs(dayDiff(deposit.date, row.date))
    if (!Number.isFinite(distance)) continue
    const dated = deposit.booked ? distance === 0 || row.date === deposit.value_date : distance <= DATE_WINDOW_DAYS
    if (!dated) continue
    const evidence = evidenceOf(row)
    if (!evidence) continue
    out.push({ row, rank: [serialOnRow(row, deposit.serial) ? 0 : 1, distance, EVIDENCE_RANK[evidence]] })
  }
  return out.sort((a, b) => compareRank(a.rank, b.rank) || a.row.date.localeCompare(b.row.date) || a.row.id.localeCompare(b.row.id))
}

const digitsOf = (value: string | null | undefined): string => (value ?? '').replace(/\D/g, '')

/** Fewest digits a reference must carry to be told from a date, a count or an amount in a row's text. */
const MIN_REFERENCE_DIGITS = 4

/**
 * How well a row's own details agree with a deposit's payments: 2 when the
 * row carries a reference of the deposit (as its reference, or as a number
 * of its own in its text), 1 when its text names one of the payers, 0 when
 * it says neither. A preference between rows that fit equally well: never
 * evidence on its own, and never a refusal, because a bank may print its own
 * id where the payer's reference would be.
 */
function agreement(row: DepositRow, deposit: AttachableDeposit): number {
  const text = `${bankText(row)} ${row.merchant_name ?? ''}`.toLowerCase()
  const rowReference = digitsOf(row.reference)
  let score = 0
  for (const payment of deposit.payments) {
    const references = [payment.reference, ...payment.extra_references].map(digitsOf).filter((r) => r.length >= MIN_REFERENCE_DIGITS)
    if (references.some((r) => r === rowReference || new RegExp(`(?<!\\d)${r}(?!\\d)`).test(text))) return 2
    const payer = (payment.payer_name ?? '').trim().toLowerCase()
    if (payer.length >= 4 && text.includes(payer)) score = 1
  }
  return score
}

/**
 * Swedbank and the savings banks through Open Payments: the deposit phrase is
 * the row's reference, and its text is the payer's message or name, or only
 * the bank's own id. The whole phrase, never the wording: a reference can
 * also be the payer's own words.
 */
function saysBankgiroAsReference(row: DepositRow): boolean {
  return BARE_DEPOSIT_PHRASE.test((row.reference ?? '').trim())
}

/** Swedbank's own id for a row, which is all its text says when it names no payer. */
const BANK_ID_ONLY = /^SWED\d{6}[0-9A-Z]*$/

function namesNoPayer(row: DepositRow): boolean {
  return !row.merchant_name && BANK_ID_ONLY.test(bankText(row))
}

const plain = (value: string | null | undefined): string => (value ?? '').replace(/\s+/g, ' ').trim().toLowerCase()

/** The numbers in a text, without the zeros a bank pads them with. */
const numbersIn = (value: string | null | undefined): string[] => ((value ?? '').match(/\d+/g) ?? []).map((n) => n.replace(/^0+(?=\d)/, ''))

/** The numbers a payment gives as references of their own. Digits inside a free text ("Hyra 2026") are none. */
function referenceNumbers(payment: BgMaxPayment): string[] {
  return [payment.reference, ...payment.extra_references]
    .filter((r) => /^\d+$/.test((r ?? '').trim()))
    .flatMap(numbersIn)
    .filter((n) => n.length >= MIN_REFERENCE_DIGITS)
}

/** Whether the payment's own reference stands in the row's text; the bank's id is not the payer's text. */
function carriesReference(row: DepositRow, payment: BgMaxPayment): boolean {
  const numbers = namesNoPayer(row) ? [] : numbersIn(bankText(row))
  return referenceNumbers(payment).some((n) => numbers.includes(n))
}

/** Two names of one payer: one may be missing, or carry more than the other (a file may add a department). */
function namesAgree(a: string | null | undefined, b: string | null | undefined): boolean {
  const [one, other] = [plain(a), plain(b)]
  return !one || !other || `${one} `.startsWith(`${other} `) || `${other} `.startsWith(`${one} `)
}

/**
 * The row names its payer, so it is a deposit of one payment: this one, when
 * every number in the text is one the payment carries, and either its
 * reference stands there and the names agree, or the payer is the same and
 * the day too.
 */
function namesItsPayment(row: DepositRow, deposit: AttachableDeposit): boolean {
  const [payment, ...others] = deposit.payments
  if (!payment || others.length > 0 || namesNoPayer(row)) return false
  const known = new Set([payment.reference, ...payment.extra_references, payment.message, payment.payer_name].flatMap(numbersIn))
  if (numbersIn(bankText(row)).some((n) => !known.has(n))) return false
  if (carriesReference(row, payment)) return namesAgree(payment.payer_name, row.merchant_name)
  const payer = plain(payment.payer_name)
  return row.date === deposit.date && payer !== '' && payer === (plain(row.merchant_name) || plain(bankText(row)))
}

/**
 * The same payment: by Bankgirot's serial number where both have one, else by
 * amount, reference number and payer (a camt.054 notification has ids of its own).
 */
function isStoredPayment(part: StoredPart, payment: BgMaxPayment): boolean {
  if (payment.bgc_serial && /^\d{12}$/.test(part.provider_part_id ?? '')) return payment.bgc_serial === part.provider_part_id
  return (
    amountToOre(payment.amount) === amountToOre(part.amount) &&
    payment.reference === part.reference &&
    /^\d+$/.test(payment.reference ?? '') &&
    namesAgree(payment.payer_name, part.counterparty_name)
  )
}

/** Nobody has booked, linked or ignored the row. */
function isUndecided(row: DepositRow): boolean {
  return !row.journal_entry_id && !row.invoice_id && !row.supplier_invoice_id && !row.is_ignored
}

/** The row got this deposit's payments from an earlier upload. */
function carriesItsPayments(row: DepositRow, deposit: AttachableDeposit): boolean {
  return (row.parts ?? []).some((part) => deposit.payments.some((payment) => isStoredPayment(part, payment)))
}

/** The row already carries payments, and none of them is this deposit's: it is another deposit. */
function carriesOtherPayments(row: DepositRow, deposit: AttachableDeposit): boolean {
  return Boolean(row.parts?.length) && !carriesItsPayments(row, deposit)
}

/**
 * What makes a row that says bankgiro as its reference a deposit's, the
 * strongest first. With equal rents or fees the row of the day before is
 * another payer's, so a row with only the bank's id is taken on the payment
 * date alone.
 */
const BY_REFERENCE: ReadonlyArray<(row: DepositRow, deposit: AttachableDeposit) => boolean> = [
  namesItsPayment,
  carriesItsPayments,
  (row, deposit) => namesNoPayer(row) && row.date === deposit.date,
]

/** Whether a row with only the bank's id could be this deposit too, booked on its payment date or some days late. */
function couldBeBookedLate(row: DepositRow, deposit: AttachableDeposit): boolean {
  if (!namesNoPayer(row) || amountToOre(row.amount) !== amountToOre(deposit.amount) || carriesOtherPayments(row, deposit)) return false
  const late = dayDiff(deposit.date, row.date)
  return late >= 0 && late <= DATE_WINDOW_DAYS
}

/** What a row says of itself, for telling rows apart. */
function ownWords(row: DepositRow): string {
  return [bankText(row), row.merchant_name ?? '', digitsOf(row.reference), row.counterparty_account ?? ''].join('|').toLowerCase()
}

/**
 * Which row of a tier each deposit of a group takes. The rows fit every
 * deposit of the group equally well by evidence, so what tells them apart is
 * what they say themselves: a row that agrees with a deposit goes to it.
 * The rows left over are paired in order with the deposits left over only
 * when they say the same thing and are no more than those deposits; then
 * nothing distinguishes them and each is one of the deposits. Otherwise the
 * deposits left over are ambiguous between `unresolved` rows.
 */
function pairTier(
  group: readonly AttachableDeposit[],
  tier: readonly DepositRow[],
): { rows: Array<DepositRow | null>; unresolved: number } {
  const rows: Array<DepositRow | null> = group.map(() => null)
  const used = new Set<number>()
  const agreeing = group
    .flatMap((deposit, d) => tier.map((row, r) => ({ d, r, score: agreement(row, deposit) })))
    .filter((pair) => pair.score > 0)
    .sort((a, b) => b.score - a.score || a.d - b.d || a.r - b.r)
  for (const pair of agreeing) {
    if (rows[pair.d] || used.has(pair.r)) continue
    rows[pair.d] = tier[pair.r]!
    used.add(pair.r)
  }

  const restRows = tier.filter((_, r) => !used.has(r))
  const restDeposits = group.map((_, d) => d).filter((d) => !rows[d])
  if (restRows.length === 0 || restDeposits.length === 0) return { rows, unresolved: 0 }
  const alike = restRows.every((row) => ownWords(row) === ownWords(restRows[0]!))
  if (restRows.length > restDeposits.length || !alike) return { rows, unresolved: restRows.length }
  restRows.forEach((row, i) => {
    rows[restDeposits[i]!] = row
  })
  return { rows, unresolved: 0 }
}

/**
 * The bank row of each deposit, in the deposits' order: by what the rows say
 * in their text or by their account, then, for the deposits left without a
 * row, by their reference.
 * `accounts` holds, per deposit, the cash accounts that are the account its
 * source names (depositAccounts); absent for a source that names none.
 */
export function matchDepositsToRows(
  deposits: readonly AttachableDeposit[],
  rows: readonly DepositRow[],
  register: GiroRegister,
  accounts?: ReadonlyArray<ReadonlySet<string> | null>,
): DepositMatch[] {
  const results = pairDeposits(
    deposits,
    deposits.map((deposit, index) => candidatesFor(deposit, rows, (row) => depositEvidence(row, deposit, register, accounts?.[index] ?? null))),
    accounts,
  )
  const phraseRows = rows.filter((row) => saysBankgiroAsReference(row) && !readGiroCounterparty(row, register))
  for (const isIts of phraseRows.length > 0 ? BY_REFERENCE : []) {
    // Not for a source that names the account (a row on that account is evidence
    // already), nor for our own debits (nothing says that they were paid).
    const left = deposits.map((_, index) => index).filter((i) => results[i]!.status === 'no_row' && !deposits[i]!.account && !deposits[i]!.expected)
    const taken = new Set(results.flatMap((r) => (r.status === 'matched' ? [r.row.id] : [])))
    // Payments of a deposit whose own row, with its OCR, is here by now were on
    // the wrong one: that row is free, unless a person has already decided it.
    const isMoved = (row: DepositRow) =>
      isUndecided(row) && results.some((r, i) => r.status === 'matched' && !r.unconfirmed && carriesItsPayments(row, deposits[i]!))
    const free = phraseRows.filter((row) => !taken.has(row.id)).map((row) => (row.parts?.length && isMoved(row) ? { ...row, parts: null } : row))
    const waiting = left.map((index) => deposits[index]!)
    const offered = waiting.map((deposit) =>
      candidatesFor(deposit, free, (row) => (!carriesOtherPayments(row, deposit) && isIts(row, deposit) ? 'worded' : null)),
    )
    const matches = pairDeposits(waiting, offered)
    // Without a row, or one of more equal deposits than there are rows to tell apart.
    const lacksRow = matches.map((match, i) => {
      if (match.status !== 'ambiguous') return match.status === 'no_row'
      const alike = waiting.filter((d, k) => matches[k]!.status === 'ambiguous' && d.date === waiting[i]!.date && amountToOre(d.amount) === amountToOre(waiting[i]!.amount))
      return alike.length > match.candidates
    })
    // A row that could as well be a deposit still without one does not say
    // which of them it is, and a row is missing: it goes to neither, and the
    // file uploaded again after the next sync settles it.
    const isShared = (row: DepositRow, rank: Rank) =>
      waiting.some(
        (deposit, other) =>
          (lacksRow[other] && couldBeBookedLate(row, deposit)) ||
          (matches[other]!.status !== 'matched' && offered[other]!.some((c) => c.row.id === row.id && compareRank(c.rank, rank) <= 0)),
      )
    left.forEach((index, position) => {
      const match = matches[position]!
      if (match.status !== 'matched') {
        results[index] = match
        return
      }
      if (isShared(match.row, offered[position]!.find((c) => c.row.id === match.row.id)!.rank)) return
      const [payment, ...others] = deposits[index]!.payments
      const confirmed = payment !== undefined && others.length === 0 && carriesReference(match.row, payment)
      results[index] = confirmed ? match : { ...match, unconfirmed: true }
    })
  }
  return results
}

/**
 * Pairs deposits with their candidate rows. Deposits that look the same
 * (date, value date, amount, bankgiro, serial, account and candidate rows)
 * are paired with those rows by pairTier. The deposit whose closest row is
 * closest claims first, and between equals the one with the fewest rows to
 * choose from, so a deposit whose own row has not synced never takes a
 * neighbour's row the neighbour fits better, and a deposit with one possible
 * row is not left without it by one that has two.
 */
function pairDeposits(
  deposits: readonly AttachableDeposit[],
  candidates: ReadonlyArray<readonly Candidate[]>,
  accounts?: ReadonlyArray<ReadonlySet<string> | null>,
): DepositMatch[] {
  const results: DepositMatch[] = deposits.map(() => ({ status: 'no_row' }))
  const groups = new Map<string, number[]>()
  deposits.forEach((d, index) => {
    const account = [...(accounts?.[index] ?? [])].sort().join(',')
    const key = `${d.date}|${d.value_date ?? ''}|${amountToOre(d.amount)}|${d.currency}|${giroKey(d.bankgiro)}|${d.serial ?? ''}|${account}|${candidates[index]!.map((c) => c.row.id).join(',')}`
    groups.set(key, [...(groups.get(key) ?? []), index])
  })
  const pending = [...groups.values()]
  const taken = new Set<string>()
  const free = (index: number) => candidates[index]!.filter((c) => !taken.has(c.row.id))

  while (pending.length > 0) {
    let best = -1
    let bestRank: Rank | null = null
    let bestChoices = 0
    for (let g = 0; g < pending.length; g++) {
      const open = free(pending[g]![0]!)
      const top = open[0]
      if (!top) continue
      const order = bestRank === null ? -1 : compareRank(top.rank, bestRank)
      if (order < 0 || (order === 0 && open.length < bestChoices)) {
        best = g
        bestRank = top.rank
        bestChoices = open.length
      }
    }
    if (best === -1) break // every remaining deposit: no free row

    const group = pending[best]!
    const open = free(group[0]!)
    const tier = open.filter((c) => compareRank(c.rank, open[0]!.rank) === 0).map((c) => c.row)
    const paired = pairTier(group.map((index) => deposits[index]!), tier)
    const waiting: number[] = []
    group.forEach((index, position) => {
      const row = paired.rows[position]
      if (row) {
        results[index] = { status: 'matched', row }
        taken.add(row.id)
      } else if (paired.unresolved > 0) {
        results[index] = { status: 'ambiguous', candidates: paired.unresolved }
      } else {
        waiting.push(index) // no row of this tier is left for it: a later tier may hold one
      }
    })
    if (waiting.length === 0) pending.splice(best, 1)
    else pending[best] = waiting
  }
  return results
}

// ── Attaching (I/O) ─────────────────────────────────────────────────────

export interface DepositOutcome {
  date: string
  amount: number
  /** The receiving bankgiro; null when the source names none for the deposit. */
  bankgiro: string | null
  payments: number
  status: DepositMatch['status']
  /** The bank row the deposit attached to (status 'matched'). */
  transaction_id: string | null
  /** Payments that got an open customer invoice suggested. */
  suggested: number
}

export interface AttachSummary {
  /** True when the split was written; false for a preview. */
  applied: boolean
  deposits: number
  payments: number
  matched_deposits: number
  matched_payments: number
  /** Payments that got an open customer invoice suggested (applied only). */
  suggested_payments: number
  /** Rows whose payments all resolved: ready for one batch allocation, or one single match (applied only). */
  ready_rows: number
  /**
   * Rows booked against their invoices on upload, every payment naming its
   * invoice by OCR, where the company switched auto_book_customer_payments
   * on (applied only). Not counted in ready_rows.
   */
  booked_rows: number
  no_row: number
  ambiguous: number
  outcomes: DepositOutcome[]
}

export interface AttachInput {
  companyId: string
  userId: string
  deposits: readonly AttachableDeposit[]
  /** False: read and match only (the preview). True: write each matched row's split. */
  apply: boolean
  /** Where the deposits come from, for the match log; a BG Max file when left out. */
  source?: 'bgmax' | 'camt054'
}

function shiftDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

/** The company's incoming rows that could be one of the deposits: amounts in the file, dates in its window. */
async function loadDepositRows(supabase: SupabaseClient, companyId: string, deposits: readonly AttachableDeposit[]): Promise<DepositRow[]> {
  if (deposits.length === 0) return []
  // A notification's entry may sit on its value date, which can lie outside the window around its booking date.
  const dates = deposits.flatMap((d) => (d.value_date ? [d.date, d.value_date] : [d.date])).sort()
  const from = shiftDays(dates[0]!, -DATE_WINDOW_DAYS)
  const to = shiftDays(dates[dates.length - 1]!, DATE_WINDOW_DAYS)
  const amounts = [...new Set(deposits.map((d) => d.amount))]
  const rows: DepositRow[] = []
  // A year's file can carry hundreds of amounts: keep each request's filter short.
  for (let i = 0; i < amounts.length; i += 100) {
    const chunk = amounts.slice(i, i + 100)
    rows.push(
      ...(await fetchAllRows<DepositRow>(({ from: start, to: end }) =>
        supabase
          .from('transactions')
          // One literal, so the schema guard (tests/schema/no-phantom-columns) can read it.
          .select(
            'id, date, amount, currency, cash_account_id, description, original_description, merchant_name, counterparty_account, reference, journal_entry_id, invoice_id, supplier_invoice_id, is_ignored, potential_invoice_id, potential_journal_entry_id, potential_match_method, parts:bank_transaction_parts(provider_part_id, amount, reference, counterparty_name)',
          )
          .eq('company_id', companyId)
          .gt('amount', 0)
          .gte('date', from)
          .lte('date', to)
          .in('amount', chunk)
          .order('id', { ascending: true })
          .range(start, end),
      )),
    )
  }
  return rows
}

/**
 * Per deposit, the cash accounts that are the account its source names (one
 * rule for "this file is that account": isFileAccount), or null when the
 * source names none or none of the company's accounts is it. Read only when
 * a deposit names an account, so a BG Max file costs no extra query.
 */
async function depositAccounts(
  supabase: SupabaseClient,
  companyId: string,
  deposits: readonly AttachableDeposit[],
): Promise<Array<ReadonlySet<string> | null>> {
  if (!deposits.some((d) => d.account)) return deposits.map(() => null)
  const { data, error } = await supabase
    .from('cash_accounts')
    .select('id, ledger_account, iban, bban, clearing_number, account_number, currency, enabled, is_primary, bank_connection_id')
    .eq('company_id', companyId)
  if (error) throw error
  const cashAccounts = (data ?? []) as Array<FileAccountCandidate & { id: string }>
  return deposits.map((deposit) => {
    const identity = deposit.account
    if (!identity) return null
    const ids = cashAccounts
      .filter((row) => !row.currency || row.currency.toUpperCase() === deposit.currency)
      .filter((row) => isFileAccount(identity, row))
      .map((row) => row.id)
    return ids.length > 0 ? new Set(ids) : null
  })
}

/**
 * Match each deposit to its bank row and, when `apply`, write the row's
 * split with the invoice suggestions. A refused write fails the call: the
 * person sees it and can upload again, and every split written before it is
 * already whole (a split replaces the row's previous one).
 */
export async function attachBgMaxDeposits(supabase: SupabaseClient, input: AttachInput): Promise<AttachSummary> {
  const { companyId, userId, deposits, apply, source = 'bgmax' } = input
  const [rows, register, accounts] = await Promise.all([
    loadDepositRows(supabase, companyId, deposits),
    loadGiroRegister(supabase, companyId),
    depositAccounts(supabase, companyId, deposits),
  ])
  const matches = matchDepositsToRows(deposits, rows, register, accounts)

  const pool = apply && matches.some((m) => m.status === 'matched') ? await loadInvoiceMatchPool(supabase, companyId) : null
  // A payment that names its invoice by OCR books on upload where the company
  // asked for it (lib/invoices/customer-payment-auto-book.ts), except on an
  // unconfirmed row: that one is suggested.
  const autoBook = pool ? await readCustomerPaymentAutoBook(supabase, companyId) : false
  const bookCtx = { supabase, companyId, userId, log: createLogger('import/deposit-specification', { companyId }) }
  // An invoice is offered to one payment of the file, never two.
  const claimed = new Set<string>()
  const outcomes: DepositOutcome[] = []
  let readyRows = 0
  let bookedRows = 0

  for (let index = 0; index < deposits.length; index++) {
    const deposit = deposits[index]!
    const match = matches[index]!
    const outcome: DepositOutcome = {
      date: deposit.date,
      amount: deposit.amount,
      bankgiro: deposit.bankgiro,
      payments: deposit.payments.length,
      status: match.status,
      transaction_id: match.status === 'matched' ? match.row.id : null,
      suggested: 0,
    }
    outcomes.push(outcome)
    if (match.status !== 'matched' || !apply) continue

    const row = match.row
    const mayBook = autoBook && !match.unconfirmed
    const parts = deposit.payments.map((p) => paymentToPart(p, deposit.currency))
    const open = isUndecided(row)
    const { suggestions, complete } = await applyTransactionSplit(supabase, {
      companyId,
      userId,
      tx: row,
      parts,
      pools: open && pool ? { customerInvoices: pool.invoices, supplierInvoices: [], excludeInvoiceIds: claimed } : null,
    })
    for (const s of suggestions ?? []) {
      if (s.suggested_invoice_id) {
        claimed.add(s.suggested_invoice_id)
        outcome.suggested++
      }
    }
    if (complete) {
      const allocations = mayBook && pool && suggestions ? exactReferenceSplitAllocations(parts, suggestions, pool.invoices) : null
      if (allocations && (await autoBookSplitDeposit(bookCtx, row, allocations)).ok) bookedRows++
      else readyRows++
      continue
    }

    // One payment that settles one invoice: the row's own one-click match,
    // the hint ingest gives a row whose reference names the invoice. A hint
    // or voucher suggestion the row already carries stands.
    const only = suggestions?.length === 1 ? suggestions[0] : null
    if (!only?.suggested_invoice_id || amountToOre(parts[0]!.amount) !== amountToOre(row.amount)) continue
    if (mayBook && pool && open && invoiceNamedExactly(parts[0]!.reference, parts[0]!.currency, pool.invoices)?.id === only.suggested_invoice_id) {
      const booked = await autoBookCustomerPayment(bookCtx, row, { id: only.suggested_invoice_id })
      if (booked.ok) {
        bookedRows++
        continue
      }
    }
    if (row.potential_invoice_id === only.suggested_invoice_id) {
      readyRows++ // the same file again: the hint is already there
      continue
    }
    if (!row.potential_invoice_id && !row.potential_journal_entry_id) {
      const { error } = await supabase
        .from('transactions')
        .update({ potential_invoice_id: only.suggested_invoice_id })
        .eq('id', row.id)
        .eq('company_id', companyId)
      if (error) throw error
      await logMatchEvent(supabase, userId, row.id, 'auto_suggested', {
        invoiceId: only.suggested_invoice_id,
        matchMethod: `${source}_${only.suggestion_reason ?? 'reference'}`,
      })
      readyRows++
    }
  }

  const matched = outcomes.filter((o) => o.status === 'matched')
  return {
    applied: apply,
    deposits: deposits.length,
    payments: deposits.reduce((n, d) => n + d.payments.length, 0),
    matched_deposits: matched.length,
    matched_payments: matched.reduce((n, o) => n + o.payments, 0),
    suggested_payments: outcomes.reduce((n, o) => n + o.suggested, 0),
    ready_rows: readyRows,
    booked_rows: bookedRows,
    no_row: outcomes.filter((o) => o.status === 'no_row').length,
    ambiguous: outcomes.filter((o) => o.status === 'ambiguous').length,
    outcomes,
  }
}
