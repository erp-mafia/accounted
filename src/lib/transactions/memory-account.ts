import type { SupabaseClient } from '@supabase/supabase-js'
import { counterpartyNameWords, namesCounterparty } from '@/lib/bookkeeping/counterparty-templates'
import { keywordMatcher } from '@/lib/bookkeeping/booking-templates'
import { normalizeMerchantName } from '@/lib/documents/core-receipt-matcher'
import { isCashLedger } from '@/lib/bookkeeping/bank-leg'
import { isSkatteverketPayment } from '@/lib/bookkeeping/skatteverket-payment'
import { ownSkattekontoOcrFor } from '@/lib/bookkeeping/own-skattekonto-ocr'
import {
  accountProposal,
  categoryForAccount,
  proposalFromTemplate,
  withUnknownVat,
  type BookingProposal,
} from '@/lib/bookkeeping/proposal'
import { refundAtShare, templatesForAccount } from './category-suggestions'
import type { VatRegistration } from '@/lib/bookkeeping/vat-registration'
import { resolveSekAmountOrNull } from '@/lib/bookkeeping/currency-utils'
import type { EntityType, Transaction } from '@/types'

/**
 * The account the company's saved memory names for a bank row: the facts an
 * agent is given (agent_memory, filterGivenFacts), which the agent block hands
 * the proposals (SavedFacts, lib/composition/saved-facts.ts) and the proposals
 * (./propose.ts) weigh before the catalog's guess. An agent saves such a fact when
 * the company tells it how something is booked ("varje utbetalning bokas
 * 7323 D / 1930 K"), and the proposals never read it, so the catalog's
 * keyword won over what the company had said.
 *
 * A fact is free text, so the rule is narrow and decided in code:
 *   - a fact speaks of the row when every word that names the row's
 *     counterparty (counterpartyNameWords, three letters or more) is in it,
 *     by the catalog's keyword rule (keywordMatcher: a longer word may sit
 *     inside a Swedish compound, "traktamente" in "utlandstraktamente");
 *   - the accounts it names are its four-digit numbers that are active
 *     accounts in the company's chart, not a date, an id, an amount or a
 *     count, and not a money ledger: a 19xx account or the row's own ledger
 *     is the bank side of the booking, never its account;
 *   - the facts that speak of the row must name exactly one account between
 *     them. Two accounts (a pension and its löneskatt, a cost and its
 *     moms), or two facts that disagree, name none.
 *
 * Which moms the account books is not in the fact: the one catalog template
 * that books the account in the row's direction says it, else the review
 * states the underlag's moms (memoryProposal).
 */

/** A saved fact as the proposals read it. */
export interface MemoryFact {
  id: string
  content: string
}

/**
 * Where the proposals get the facts the company's agents are given, newest
 * first: the agent block plugs in (lib/composition/saved-facts.ts), so this
 * block never reads the agent's memory itself. Throws when the read fails.
 */
export interface SavedFacts {
  load(supabase: SupabaseClient, companyId: string): Promise<MemoryFact[]>
}

/** The account the saved facts name for one row. */
export interface MemoryAccount {
  account: string
  /** The account's name in the company's chart. */
  account_name: string
  /** The facts that name it. */
  fact_ids: string[]
}

/** Numbers in a fact that are no account: an id, a date, an organisation, personal or giro number. */
const NOT_ACCOUNTS: readonly RegExp[] = [
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
  /\b\d{4}-\d{1,2}(?:-\d{1,2})?\b/g,
  /\b\d{1,2}[./]\d{1,2}[./]\d{2,4}\b/g,
  /\b\d{3,8}-\d{1,4}\b/g,
]

/**
 * Four digits on their own: not inside a longer number or a word, and not an
 * amount, a share or a count ("2280 kr", "1250,50", "1000 st", "25 %").
 */
const FOUR_DIGITS = /(?<![\p{L}\p{N}])(\d{4})(?!\p{N}|[.,]\d|\s*(?:kr|kronor|sek|st)(?![\p{L}\p{N}])|\s*(?::-|%))/giu

/** Four digits shaped like a year of this century: equity accounts are shaped so too ("bokas på 2013"). */
const YEAR_SHAPED = /^(20)\d{2}$/

/** What stands before an account in a booking: "på 2013", "mot 2093", "konto 2099", "bokas 2013". */
const ACCOUNT_BEFORE = /(?:^|[^\p{L}])(?:konto|kontot|på|mot|bokas|bokförs|debet|kredit)\s*:?\s*$/iu
/** What stands after an account in a booking: "2013 D", "2093 K", "2018 (debet)". */
const ACCOUNT_AFTER = /^\s*(?:[DK](?![\p{L}\p{N}])|\(?\s*(?:[Dd]ebet|[Kk]redit))/u

/**
 * The account numbers a fact names, not yet held against the chart. A number
 * shaped like a year of this century is as often a year ("lönen för december
 * 2026"), so it counts only where the text books it: after "på", "mot",
 * "konto" or "bokas", or before D, K, debet or kredit.
 */
export function accountNumbersIn(content: string): string[] {
  let text = content
  for (const pattern of NOT_ACCOUNTS) text = text.replace(pattern, (m) => ' '.repeat(m.length))
  const found = new Set<string>()
  for (const m of text.matchAll(FOUR_DIGITS)) {
    const number = m[1]
    const at = m.index ?? 0
    if (YEAR_SHAPED.test(number)) {
      const before = text.slice(Math.max(0, at - 16), at)
      const after = text.slice(at + 4, at + 16)
      if (!ACCOUNT_BEFORE.test(before) && !ACCOUNT_AFTER.test(after)) continue
    }
    found.add(number)
  }
  return [...found]
}

/** The words that must all be in a fact for it to speak of the row: shorter ones name too little. */
function rowNameWords(rowName: string): string[] {
  return counterpartyNameWords(rowName).filter((w) => w.length >= 3)
}

/** Whether a word is in a fact's text, by the catalog's keyword rule (see the top). */
function factMentions(content: string): (word: string) => boolean {
  return keywordMatcher(normalizeMerchantName(content))
}

/**
 * The facts that speak of a counterparty, whatever they name: every word that
 * names it is in the fact, by the rule above. None for a text that names no
 * one. For a reader that shows the facts beside an affär
 * (lib/operations/affar-context-load.ts) rather than reads an account off them.
 */
export function factsSpeakingOf<F extends MemoryFact>(name: string, facts: readonly F[]): F[] {
  if (!namesCounterparty(name)) return []
  const words = rowNameWords(name)
  if (words.length === 0) return []
  return facts.filter((fact) => words.every(factMentions(fact.content)))
}

/** The text a row is known by, as its counterparty is matched (counterparty-templates.ts). */
function rowNameOf(tx: Pick<Transaction, 'merchant_name' | 'original_description' | 'description'>): string | null {
  return tx.merchant_name || tx.original_description || tx.description || null
}

interface ReadFact {
  id: string
  numbers: readonly string[]
  mentions: (word: string) => boolean
}

/**
 * The facts that speak of each row and the account numbers they name, before
 * the chart is read. Pure. A row with no fact that names a number is left out,
 * and so is a payment to Skatteverket (`ownOcr` as isSkatteverketPayment takes it).
 */
export function factsNamingRows(
  transactions: readonly Transaction[],
  facts: readonly MemoryFact[],
  ownOcr: string | null,
): Map<string, Array<{ id: string; numbers: readonly string[] }>> {
  const read: ReadFact[] = facts
    .map((f) => ({ id: f.id, numbers: accountNumbersIn(f.content), mentions: factMentions(f.content) }))
    .filter((f) => f.numbers.length > 0)
  const out = new Map<string, Array<{ id: string; numbers: readonly string[] }>>()
  if (read.length === 0) return out
  for (const tx of transactions) {
    // A payment to Skatteverket books on the skattekonto (leadWithSkattekonto).
    if (isSkatteverketPayment(tx, ownOcr)) continue
    const rowName = rowNameOf(tx)
    if (!rowName || !namesCounterparty(rowName)) continue
    const words = rowNameWords(rowName)
    if (words.length === 0) continue
    const hits = read.filter((f) => words.every(f.mentions)).map(({ id, numbers }) => ({ id, numbers }))
    if (hits.length > 0) out.set(tx.id, hits)
  }
  return out
}

/**
 * The account the company's saved facts name for each row, where they name
 * exactly one. Reads the chart for the numbers named, and the rows' own
 * ledgers, only when a fact speaks of a row. Throws when a read fails.
 */
export async function memoryAccountsFor(
  supabase: SupabaseClient,
  companyId: string,
  transactions: readonly Transaction[],
  facts: readonly MemoryFact[],
  ownOcr?: string | null,
): Promise<Map<string, MemoryAccount>> {
  const out = new Map<string, MemoryAccount>()
  const named = factsNamingRows(transactions, facts, await ownSkattekontoOcrFor(supabase, companyId, transactions, ownOcr))
  if (named.size === 0) return out

  const numbers = [...new Set([...named.values()].flatMap((hits) => hits.flatMap((h) => h.numbers)))]
  const cashAccountIds = [
    ...new Set(transactions.filter((tx) => named.has(tx.id) && tx.cash_account_id).map((tx) => tx.cash_account_id as string)),
  ]
  const [chartRead, ledgerRead] = await Promise.all([
    supabase
      .from('chart_of_accounts')
      .select('account_number, account_name')
      .eq('company_id', companyId)
      .eq('is_active', true)
      .in('account_number', numbers),
    cashAccountIds.length > 0
      ? supabase.from('cash_accounts').select('id, ledger_account').eq('company_id', companyId).in('id', cashAccountIds)
      : Promise.resolve({ data: [], error: null }),
  ])
  if (chartRead.error) throw new Error(`Failed to read the chart for saved facts: ${chartRead.error.message}`)
  if (ledgerRead.error) throw new Error(`Failed to read the rows' ledgers for saved facts: ${ledgerRead.error.message}`)
  const chart = new Map(
    ((chartRead.data ?? []) as Array<{ account_number: string; account_name: string }>).map((a) => [a.account_number, a.account_name]),
  )
  const ledgers = new Map(
    ((ledgerRead.data ?? []) as Array<{ id: string; ledger_account: string | null }>).map((c) => [c.id, c.ledger_account]),
  )

  for (const tx of transactions) {
    const hits = named.get(tx.id)
    if (!hits) continue
    const own = tx.cash_account_id ? ledgers.get(tx.cash_account_id) : null
    const accountsOf = (numbersOfFact: readonly string[]) =>
      numbersOfFact.filter((n) => chart.has(n) && !isCashLedger(n) && n !== own)
    const naming = hits.map((h) => ({ id: h.id, accounts: accountsOf(h.numbers) })).filter((h) => h.accounts.length > 0)
    const accounts = [...new Set(naming.flatMap((h) => h.accounts))]
    if (accounts.length !== 1) continue
    const [account] = accounts
    out.set(tx.id, { account, account_name: chart.get(account) ?? account, fact_ids: naming.map((h) => h.id) })
  }
  return out
}

/**
 * What a saved fact is worth beside the other sources: the company said it,
 * but which fact speaks of the row is read from free text, so it is reviewed
 * (direct-booking.ts books no 'memory' proposal without a review).
 */
export const MEMORY_CONFIDENCE = 0.9

/**
 * The proposal of the account the saved facts name. The fact says the
 * account, not the moms: the one catalog template that books the account in
 * the row's direction books it with that template's moms, and an account
 * several templates or none book (5420 is Swedish software at 25 % and a SaaS
 * from abroad with reverse charge) books through a review that states the
 * underlag's moms (withUnknownVat). A refund on an account a template books
 * at part of its moms takes back that share (refundAtShare).
 */
export function memoryProposal(
  tx: Pick<Transaction, 'amount'> & Partial<Pick<Transaction, 'amount_sek' | 'currency' | 'exchange_rate'>>,
  memory: MemoryAccount,
  entityType?: EntityType,
  vatRegistered?: VatRegistration,
): BookingProposal {
  const direction = tx.amount < 0 ? 'expense' : 'income'
  const templates = templatesForAccount(memory.account, direction, entityType)
  const description = `Bolagets sparade minne säger konto ${memory.account} för motparten`
  const base =
    templates.length === 1
      ? proposalFromTemplate(templates[0], 'memory', MEMORY_CONFIDENCE)
      : withUnknownVat(
          accountProposal({
            id: `memory:${memory.account}`,
            source: 'memory',
            account: memory.account,
            label: memory.account_name,
            category: categoryForAccount(memory.account, entityType),
            vat_treatment: null,
            amount: tx.amount,
            confidence: MEMORY_CONFIDENCE,
          }),
        )
  const amountSek = resolveSekAmountOrNull(tx.amount, tx.amount_sek, tx.currency, tx.exchange_rate)
  return { ...(refundAtShare(base, tx.amount, entityType, vatRegistered, amountSek) ?? base), description_sv: description, requires_review: true, memory_fact_ids: memory.fact_ids }
}
