/**
 * The parts of scripts/backtest-categorize-models.ts that can be tested
 * without a database or a model: which booked rows count and what the model is
 * shown for each, what an answer is scored against, what a call costs, the
 * budget stop and the printed tables. See the script's header for how to run.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { refusesForcedTool, structuredMaxTokens } from '@/lib/ai/services/anthropic-family'
import { StructuredAnswerError } from '@/lib/ai/structured-answer-error'
import type { AiEffort, AiService, AiUsage, GenerateStructuredRequest, GenerateStructuredResult } from '@/lib/ai/types'
import { slateFromProposals } from '@/lib/agent/categorize/candidates'
import { readLeavesMomsUnknown } from '@/lib/agent/categorize/read-shape'
import {
  accountsOnOffer,
  selectAccount,
  type AccountCandidate,
  type AccountSelection,
  type SelectAccountInput,
} from '@/lib/agent/categorize/select-account'
import { getTemplateById } from '@/lib/bookkeeping/booking-templates'
import { getAccountName } from '@/lib/bookkeeping/client-account-names'
import { normalizeCounterpartyName } from '@/lib/bookkeeping/counterparty-templates'
import { rateOfStatedVat } from '@/lib/bookkeeping/gross-split'
import { slateAccount, type BookingProposal, type ProposalSource } from '@/lib/bookkeeping/proposal'
import {
  DEFAULT_REVERSE_CHARGE_KIND,
  getVatRate,
  isReverseChargeVatAccount,
  resolveReverseChargeRate,
  reverseChargeKindForBasisAccount,
  reverseChargeKindOnOwnAccount,
  type ChartVatTreatments,
} from '@/lib/bookkeeping/vat-entries'
import { isRateBearing } from '@/lib/bookkeeping/vat-registration'
import { readCompanyOrgNumber } from '@/lib/company/org-number'
import { orgNumberKey } from '@/lib/invariants/org-number'
import { isUuid } from '@/lib/invariants/uuid'
import { LEGAL_PROVIDER } from '@/lib/legal/documents'
import { businessAccountOfLines, carriesMomsLine } from '@/lib/suggestion-log/business-account'
import type { LoggedSuggestion } from '@/lib/suggestion-log/classify'
import { booksWithoutReview } from '@/lib/transactions/direct-booking'
import { fiktivOutputVatRate } from '@/lib/vat/moms-box-mapping'

// ---------------------------------------------------------------------------
// Whose books
// ---------------------------------------------------------------------------

/**
 * The one company an evaluation may read: the company that runs the service,
 * named by its id in BACKTEST_OWN_COMPANY_ID. The id is not taken on trust:
 * the company's org number must be the one the service's own legal documents
 * carry (LEGAL_PROVIDER), so a customer's id is refused whoever types it.
 */
export async function ownCompanyId(supabase: SupabaseClient, named: string | undefined): Promise<string> {
  const id = named?.trim() ?? ''
  if (!id) throw new Error('Set BACKTEST_OWN_COMPANY_ID to the id of the company that runs the service. No other company is ever read.')
  if (!isUuid(id)) throw new Error('BACKTEST_OWN_COMPANY_ID must be exactly one company id.')
  const orgNumber = orgNumberKey(await readCompanyOrgNumber(supabase, id))
  if (orgNumber === null || orgNumber !== orgNumberKey(LEGAL_PROVIDER.orgNumber)) {
    throw new Error('Refused: BACKTEST_OWN_COMPANY_ID is not the company that runs the service.')
  }
  return id
}

/** A fetch that can only read: anything but GET or HEAD throws before it is sent. */
export function readOnlyFetch(send: typeof fetch): typeof fetch {
  return async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
    if (method !== 'GET' && method !== 'HEAD') throw new Error(`Refused: this script only reads the database (${method})`)
    return send(input, init)
  }
}

// ---------------------------------------------------------------------------
// What was booked
// ---------------------------------------------------------------------------

export interface BookedLine {
  account: string
  debit: number
  credit: number
}

/** The VAT case the books hold. 'none' is a purchase booked without any moms line. */
export type BookedVatCase = 'domestic' | 'reverse_charge_eu' | 'reverse_charge_non_eu' | 'none'

/** The VAT case an answer books. 'unknown': it leaves the moms to the person who books. */
export type AnsweredVatCase = BookedVatCase | 'abroad' | 'unknown'

/**
 * The VAT case of posted lines, or null when it is one the model has no answer
 * for (import, omvänd skattskyldighet within Sweden, a reverse charge without
 * its box, two cases in one verifikat). The box of a reverse charge is read
 * off the basis account or the account's momskod, as the momsdeklaration does.
 */
export function bookedVatCase(lines: readonly BookedLine[], chart: ChartVatTreatments): BookedVatCase | null {
  if (!carriesMomsLine(lines)) return 'none'
  const swedish = lines.some((l) => l.debit > 0 && isSwedishInputVat(l.account))
  if (!lines.some((l) => isReverseChargeVatAccount(l.account))) return swedish ? 'domestic' : null
  if (swedish) return null
  const kinds = new Set(
    lines.filter((l) => l.debit > 0).flatMap((l) => reverseChargeKindOnOwnAccount(l.account, chart.get(l.account))?.kind ?? []),
  )
  if (kinds.size !== 1) return null
  const [kind] = kinds
  if (kind === 'non_eu_services') return 'reverse_charge_non_eu'
  return kind === 'domestic_services' ? null : 'reverse_charge_eu'
}

/** A deductible Swedish moms line (264x), the input legs of a reverse charge aside. */
const isSwedishInputVat = (account: string): boolean => account.startsWith('264') && !isReverseChargeVatAccount(account)

/**
 * The VAT rate of posted lines: 0 without moms, the rate the moms is of the
 * net on `account`, or the rate of the account a reverse charge is declared
 * on. Null when the lines state no one rate: a document with two rates, or
 * moms deducted in part (representation, a hired car).
 */
export function bookedVatRate(lines: readonly BookedLine[], vat: BookedVatCase, account: string): number | null {
  if (vat === 'none') return 0
  if (vat === 'domestic') {
    const booked = (of: (account: string) => boolean) => lines.filter((l) => of(l.account)).reduce((sum, l) => sum + l.debit - l.credit, 0)
    return rateOfStatedVat(booked(isSwedishInputVat), booked((a) => a === account))
  }
  const rates = new Set(lines.filter((l) => l.credit > 0).flatMap((l) => fiktivOutputVatRate(l.account) ?? []))
  return rates.size === 1 ? [...rates][0] : null
}

/** The VAT case a selection books, read off what the booking would be made from. */
export function answeredVatCase(selection: AccountSelection, candidates: AccountCandidate[]): AnsweredVatCase {
  const leavesMoms = readLeavesMomsUnknown({
    account: selection.account,
    from_candidate: selection.fromCandidate,
    vat_treatment: selection.vatTreatment,
    candidates,
  })
  if (leavesMoms || selection.vatTreatment === 'reverse_charge_domestic') return 'unknown'
  if (selection.vatTreatment === 'reverse_charge') {
    // Without a kind it books the engine's default box.
    const kind = selection.reverseChargeKind ?? DEFAULT_REVERSE_CHARGE_KIND
    return kind === 'non_eu_services' ? 'reverse_charge_non_eu' : 'reverse_charge_eu'
  }
  if (isRateBearing(selection.vatTreatment)) return 'domestic'
  return selection.vatCase === 'abroad' ? 'abroad' : 'none'
}

/**
 * Whether the answer books the moms the books hold. A purchase taxed abroad
 * and one without VAT post the same lines, so the books cannot tell the two
 * apart: either answer is right where no moms was booked.
 */
export function vatCaseIsRight(answered: AnsweredVatCase, booked: BookedVatCase): boolean {
  return answered === booked || (answered === 'abroad' && booked === 'none')
}

/**
 * The rate an answer books: its account's or category's for Swedish VAT, the
 * engine's own for a reverse charge, 0 without moms. Null when it leaves the
 * moms to the person who books.
 */
export function answeredVatRate(answered: AnsweredVatCase, selection: Pick<AccountSelection, 'account' | 'vatTreatment'>): number | null {
  if (answered === 'unknown') return null
  if (answered === 'domestic') return selection.vatTreatment ? getVatRate(selection.vatTreatment) : null
  if (answered === 'none' || answered === 'abroad') return 0
  return reverseChargeKindForBasisAccount(selection.account ?? '')?.rate ?? resolveReverseChargeRate({})
}

// ---------------------------------------------------------------------------
// What the model is shown: the candidates from before the booking
// ---------------------------------------------------------------------------

/** The stored read of a row (transaction_assistant_reads), as far as the slate goes. */
export interface StoredSlate {
  candidates: AccountCandidate[]
  updated_at: string
}

/** One decision on a bank line (suggestion_log), as far as the slate goes. */
export interface LoggedDecision {
  created_at: string
  outcome: string
  rule_version: string | null
  final: { journal_entry_id?: string | null } | null
  suggestions: LoggedSuggestion[]
}

export interface SlateBefore {
  candidates: AccountCandidate[]
  source: 'read' | 'log'
  /** A model's own suggestion was on the row when it was booked, so the booking may lean towards it. */
  suggestionShown: boolean
}

const PROPOSAL_SOURCE: Record<LoggedSuggestion['source'], ProposalSource> = {
  assistant: 'assistant',
  rule: 'rule',
  catalog: 'catalog',
  counterparty_template: 'counterparty',
  recent: 'recent',
  clearing: 'clearing',
  precedent: 'precedent',
  memory: 'memory',
  transfer: 'transfer',
}

/** A logged suggestion as the proposal it was. The log keeps no texts: the name is the template's or the account's. */
function proposalFromLog(s: LoggedSuggestion): BookingProposal {
  const { booking, debit_account, credit_account, vat_treatment, line_pattern } = s.proposal
  const name = getTemplateById(s.source_id)?.name_sv ?? getAccountName(slateAccount({ debit_account, credit_account, line_pattern }))
  return {
    template_id: s.source_id,
    source: PROPOSAL_SOURCE[s.source],
    booking,
    name_sv: name,
    name_en: name,
    group: '',
    debit_account,
    credit_account,
    confidence: s.confidence,
    description_sv: '',
    risk_level: '',
    requires_review: true,
    vat_treatment,
    ...(line_pattern ? { line_pattern } : {}),
    ...(s.evidence?.vat_unknown ? { vat_unknown: true } : {}),
  }
}

/**
 * The candidates as they stood before the row was first booked, or null when
 * nothing recorded them. Asking for them today would leak the answer: booking
 * a row teaches its counterparty rule, its mapping rule and the earlier
 * bookings, which would then propose the very account under test. So they are
 * never asked for, only read from what was written down at the time:
 *
 *   1. the stored read of the row, when it was last written before the first
 *      booking: the exact slate production gave the model;
 *   2. else the suggestions logged with the first decision. They are taken
 *      before the booking posts (lib/suggestion-log/record.ts).
 *
 * `firstEntry` is the verifikat the row was first booked on: the original when
 * today's is a correction of it, whose own learning came first.
 */
export function slateBeforeBooking(
  firstEntry: { id: string; created_at: string },
  read: StoredSlate | undefined,
  decisions: readonly LoggedDecision[],
): SlateBefore | null {
  const first = decisions
    .filter((d) => d.outcome !== 'dismissed')
    .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))[0]
  const entryAt = Date.parse(firstEntry.created_at)
  const bookedAt = first ? Math.min(entryAt, Date.parse(first.created_at)) : entryAt
  const shownInLog = first?.suggestions.some((s) => s.source === 'assistant')

  if (read && Date.parse(read.updated_at) < bookedAt) {
    return { candidates: read.candidates, source: 'read', suggestionShown: shownInLog ?? true }
  }
  if (!first) return null
  // Another verifikat held the row before this decision: its learning is in the list.
  if (first.final?.journal_entry_id !== firstEntry.id && Date.parse(first.created_at) > entryAt) return null
  // An empty list without a rules version is a list that could not be read, not a row nothing was offered for.
  if (first.suggestions.length === 0 && first.rule_version === null) return null
  return {
    candidates: slateFromProposals(first.suggestions.map(proposalFromLog)),
    source: 'log',
    suggestionShown: shownInLog ?? false,
  }
}

// ---------------------------------------------------------------------------
// The rows
// ---------------------------------------------------------------------------

export interface BankRow {
  id: string
  date: string
  amount: number
  currency: string | null
  merchant_name: string | null
  description: string | null
  original_description: string | null
  title_edited_at: string | null
  document_id: string | null
  cash_account_id: string | null
  journal_entry_id: string
}

export interface Entry {
  id: string
  status: string
  source_type: string
  correction_of_id: string | null
  created_at: string
}

export interface TestRow {
  row: BankRow
  /** Who was paid, as one key for all its rows: only ever counted, never printed. */
  merchant: string
  account: string
  vat: BookedVatCase
  rate: number
  slate: SlateBefore
}

export type LeftOut =
  | 'not a purchase booked from the bank line'
  | 'booked on several accounts'
  | 'a VAT case the assistant has no answer for'
  | 'the booked lines do not state one VAT rate'
  | 'no candidates recorded before the booking'

/** One key per merchant, by the name the counterparty rules learn under. A row that names no one is its own. */
function merchantOf(row: BankRow): string {
  return normalizeCounterpartyName(row.merchant_name || row.original_description || row.description || '') || row.id
}

export interface Books {
  entries: ReadonlyMap<string, Entry>
  linesByEntry: ReadonlyMap<string, BookedLine[]>
  reads: ReadonlyMap<string, StoredSlate>
  decisions: ReadonlyMap<string, LoggedDecision[]>
  /** Ledger account by cash account id: a card's 2890 is its bank leg, not what was bought. */
  ledgers: ReadonlyMap<string, string>
  chart: ChartVatTreatments
}

/** The verifikat the row was first booked on, through any corrections. */
function firstEntryOf(entry: Entry, entries: ReadonlyMap<string, Entry>): Entry | null {
  let first = entry
  const seen = new Set<string>()
  while (first.correction_of_id) {
    if (seen.has(first.id)) return null
    seen.add(first.id)
    const before = entries.get(first.correction_of_id)
    if (!before) return null
    first = before
  }
  return first
}

/** The rows that can be scored, in the order given, and why each other one cannot. */
export function testRows(rows: readonly BankRow[], books: Books): { rows: TestRow[]; leftOut: Map<LeftOut, number> } {
  const out: TestRow[] = []
  const leftOut = new Map<LeftOut, number>()
  const skip = (why: LeftOut) => leftOut.set(why, (leftOut.get(why) ?? 0) + 1)
  for (const row of rows) {
    const entry = books.entries.get(row.journal_entry_id)
    const first = entry ? firstEntryOf(entry, books.entries) : null
    if (!entry || entry.status !== 'posted' || first?.source_type !== 'bank_transaction') {
      skip('not a purchase booked from the bank line')
      continue
    }
    const lines = books.linesByEntry.get(entry.id) ?? []
    const ledger = row.cash_account_id ? books.ledgers.get(row.cash_account_id) : undefined
    const account = businessAccountOfLines(lines, ledger ? [ledger] : [])
    if (!account) {
      skip('booked on several accounts')
      continue
    }
    const vat = bookedVatCase(lines, books.chart)
    if (!vat) {
      skip('a VAT case the assistant has no answer for')
      continue
    }
    const rate = bookedVatRate(lines, vat, account)
    if (rate === null) {
      skip('the booked lines do not state one VAT rate')
      continue
    }
    const slate = slateBeforeBooking(first, books.reads.get(row.id), books.decisions.get(row.id) ?? [])
    if (!slate) {
      skip('no candidates recorded before the booking')
      continue
    }
    out.push({ row, merchant: merchantOf(row), account, vat, rate, slate })
  }
  return { rows: out, leftOut }
}

/**
 * What the selector is asked about a row, the same for every model. A title a
 * person rewrote may say what the purchase was booked as, so the bank's own
 * text stands in for it.
 */
export function questionFor(
  test: TestRow,
  underlag: string,
  company: Pick<SelectAccountInput, 'entityType' | 'vatRegistered'>,
): SelectAccountInput {
  const { row } = test
  const text = row.title_edited_at ? (row.original_description ?? row.description) : row.description
  return {
    ...company,
    transaction: { merchantName: row.merchant_name, description: text ?? '', amount: row.amount, date: row.date, currency: row.currency },
    underlag,
    candidates: test.slate.candidates,
  }
}

// ---------------------------------------------------------------------------
// What a call costs, and the stop
// ---------------------------------------------------------------------------

interface Price {
  input: number
  output: number
  cacheWrite: number
  cacheRead: number
}

/**
 * Dollars per million tokens: the list price with the 10 % Bedrock adds on a
 * regional (eu.) inference profile. Prompts here are far below the 100 000
 * tokens where Haiku 5.5 gets dearer.
 * https://platform.claude.com/docs/en/about-claude/pricing, read 2026-12-16.
 */
const EU_PROFILE = 1.1
const LIST_PRICE: Record<string, Price> = {
  'claude-sonnet-5': { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.2 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 },
  'claude-opus-5-5': { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01 },
}

/** Today's model first: the others are compared with it. */
export const MODELS: readonly string[] = Object.keys(LIST_PRICE)

export function costUsd(model: string, usage: AiUsage): number {
  const price = LIST_PRICE[model]
  if (!price) throw new Error(`No price for ${model}`)
  const tokens =
    (usage.inputTokens ?? 0) * price.input +
    (usage.outputTokens ?? 0) * price.output +
    (usage.cacheCreationInputTokens ?? 0) * price.cacheWrite +
    (usage.cacheReadInputTokens ?? 0) * price.cacheRead
  return (tokens * EU_PROFILE) / 1_000_000
}

const tokenUsage = (inputTokens: number, outputTokens: number): AiUsage => ({
  inputTokens,
  outputTokens,
  cacheCreationInputTokens: null,
  cacheReadInputTokens: null,
})

/** Characters the model reads: the prompts and the schema. */
const charsOf = (req: GenerateStructuredRequest): number =>
  (req.system?.length ?? 0) + req.prompt.length + JSON.stringify(req.schema).length

/** What the API adds around a tool or an output schema, rounded up (406 to 474 tokens in the price list). */
const REQUEST_OVERHEAD_TOKENS = 500

/** The most a call can cost: two characters a token, and every token of max_tokens written. */
export function callCeilingUsd(model: string, req: GenerateStructuredRequest): number {
  return costUsd(model, tokenUsage(Math.ceil(charsOf(req) / 2) + REQUEST_OVERHEAD_TOKENS, structuredMaxTokens(model, req.maxTokens)))
}

/** What a call is likely to cost: three characters a token, a short answer, and some thinking on a model that always thinks. */
export function callEstimateUsd(model: string, req: GenerateStructuredRequest): number {
  const thinks = structuredMaxTokens(model, req.maxTokens) > req.maxTokens
  return costUsd(model, tokenUsage(Math.ceil(charsOf(req) / 3) + REQUEST_OVERHEAD_TOKENS, thinks ? 600 : 200))
}

/**
 * The hard stop. Each call first holds the most it can cost, so calls in
 * flight together cannot pass the limit either; when it returns, the hold is
 * replaced with what it did cost.
 *
 * A hold covers one attempt. The SDK tries a call again, at most twice, after
 * a lost connection, a 429 or a 5xx. Those are not billed, but an answer that
 * was written and then lost on the way is, so a run can end a few cents above
 * the limit.
 */
export class Budget {
  private held = 0
  spent = 0
  constructor(readonly limitUsd: number) {}

  /** False when the call could take the run past the limit: it must not be made. */
  hold(ceilingUsd: number): boolean {
    if (this.spent + this.held + ceilingUsd > this.limitUsd) return false
    this.held += ceilingUsd
    return true
  }

  settle(ceilingUsd: number, costUsdOfCall: number): void {
    this.held -= ceilingUsd
    this.spent += costUsdOfCall
  }
}

// ---------------------------------------------------------------------------
// Asking
// ---------------------------------------------------------------------------

export type Asker = Pick<AiService, 'generateStructured'>

/** One sample: the model's answer with its price and time, or why there is none. */
export interface Draw {
  result: GenerateStructuredResult | null
  failure: string | null
  /** The service gave no answer (a quota, an outage, a time limit): nothing about how well the model books. */
  unreached: boolean
  costUsd: number
  ms: number
}

/** Why a call gave no answer, without a word of what was asked or answered. */
export function failureCode(err: unknown): string {
  if (err instanceof StructuredAnswerError) return `stopped: ${err.stopReason ?? 'unknown'}`
  const status = (err as { status?: unknown } | null)?.status
  if (typeof status === 'number') return `HTTP ${status}`
  return err instanceof Error ? err.name : 'error'
}

/** What a failed call cost: its own usage when it says, nothing when the API refused it, else the most it could. */
function costOfFailure(err: unknown, model: string, ceilingUsd: number): number {
  if (err instanceof StructuredAnswerError) return costUsd(model, err.usage)
  return typeof (err as { status?: unknown } | null)?.status === 'number' ? 0 : ceilingUsd
}

/**
 * `samples` answers of one model to one question, asked side by side as
 * production asks them, or null when the budget refused one of them.
 */
export async function draw(
  model: string,
  asker: Asker,
  question: SelectAccountInput,
  samples: number,
  budget: Budget,
  effort: AiEffort,
  now: () => number = Date.now,
): Promise<Draw[] | null> {
  const draws: Draw[] = []
  let refused = false
  const ask = async (req: GenerateStructuredRequest): Promise<GenerateStructuredResult> => {
    const nothing: GenerateStructuredResult = { value: null, model, usage: tokenUsage(0, 0) }
    const ceiling = callCeilingUsd(model, req)
    if (refused || !budget.hold(ceiling)) {
      refused = true
      return nothing
    }
    const sample: Draw = { result: null, failure: null, unreached: false, costUsd: 0, ms: 0 }
    draws.push(sample)
    const started = now()
    try {
      // Only the models that cannot take today's request are told an effort: the others get exactly what production sends.
      sample.result = await asker.generateStructured(refusesForcedTool(model) ? { ...req, effort } : req)
      sample.costUsd = costUsd(model, sample.result.usage)
    } catch (err) {
      sample.failure = failureCode(err)
      sample.unreached = !(err instanceof StructuredAnswerError)
      sample.costUsd = costOfFailure(err, model, ceiling)
    }
    sample.ms = now() - started
    budget.settle(ceiling, sample.costUsd)
    return sample.result ?? nothing
  }
  await selectAccount({ ...question, samples, service: { generateStructured: ask } })
  return refused ? null : draws
}

export interface Score {
  account: boolean
  vatCase: boolean
  /** The case and its rate: 12 % booked as 25 % is the right case at the wrong rate. */
  vatRate: boolean
  /**
   * right is the account, the VAT case and the VAT rate; review is "needs a
   * person"; stopped is a model that refused or never finished its answer;
   * unreached is a service that gave none.
   */
  outcome: 'right' | 'wrong' | 'review' | 'stopped' | 'unreached'
  /** The row's one click would book it: the direct-booking policy on this answer. */
  sure: boolean
  vatAnswer: AnsweredVatCase | null
  costUsd: number
  ms: number
}

/**
 * The score of the first `samples` draws, put through the same vote production
 * uses. Every sample count is scored on the same draws, so a difference
 * between them is the vote's and not another roll of the dice. One failed
 * sample fails the read, as in production.
 */
export async function scoreDraws(
  draws: readonly Draw[],
  samples: number,
  question: SelectAccountInput,
  truth: Pick<TestRow, 'account' | 'vat' | 'rate'>,
): Promise<Score> {
  const used = draws.slice(0, samples)
  const notRight = {
    account: false,
    vatCase: false,
    vatRate: false,
    sure: false,
    vatAnswer: null,
    costUsd: used.reduce((sum, d) => sum + d.costUsd, 0),
    ms: Math.max(...used.map((d) => d.ms)),
  }
  if (used.some((d) => d.unreached)) return { ...notRight, outcome: 'unreached' }
  const answers = used.flatMap((d) => d.result ?? [])
  if (answers.length < samples) return { ...notRight, outcome: 'stopped' }
  let next = 0
  const selection = await selectAccount({
    ...question,
    samples,
    service: { generateStructured: async () => answers[next++] },
  })
  if (selection.choice.kind === 'needs_review') return { ...notRight, outcome: 'review' }
  const account = selection.account === truth.account
  const vatAnswer = answeredVatCase(selection, question.candidates)
  const vatCase = vatCaseIsRight(vatAnswer, truth.vat)
  const vatRate = vatCase && answeredVatRate(vatAnswer, selection) === truth.rate
  const sure = booksWithoutReview({
    source: 'assistant',
    confidence: selection.confidence,
    has_underlag: !!question.underlag?.trim(),
    vat_unknown: vatAnswer === 'unknown',
  })
  return { ...notRight, account, vatCase, vatRate, outcome: account && vatRate ? 'right' : 'wrong', sure, vatAnswer }
}

export interface ScoredRow {
  merchant: string
  hasDocument: boolean
  hasCandidate: boolean
  suggestionShown: boolean
  reachable: boolean
  booked: BookedVatCase
  /** By sample count, then model. */
  scores: Map<number, Map<string, Score>>
  failures: Map<string, string[]>
}

export interface Run {
  rows: ScoredRow[]
  spentUsd: number
  stopped: 'budget' | 'failures' | null
}

/** This many rows in a row where every call to a model failed ends the run: the rest would only cost the others' calls. */
const FAILED_ROWS_IN_A_ROW = 5

/**
 * Every row through every model, one row at a time. A row counts only when all
 * models were asked about it, so they are always compared on the same rows.
 */
export async function runModels(opts: {
  askers: ReadonlyMap<string, Asker>
  rows: readonly TestRow[]
  questionOf: (test: TestRow) => Promise<SelectAccountInput>
  sampleCounts: readonly number[]
  budget: Budget
  effort: AiEffort
  onRow?: (done: number, spentUsd: number) => void
}): Promise<Run> {
  const { askers, budget, sampleCounts } = opts
  const most = Math.max(...sampleCounts)
  const scored: ScoredRow[] = []
  const failedInARow = new Map<string, number>()
  for (const test of opts.rows) {
    const question = await opts.questionOf(test)
    const drawn = await Promise.all(
      [...askers].map(async ([model, asker]) => ({ model, draws: await draw(model, asker, question, most, budget, opts.effort) })),
    )
    const scores = new Map<number, Map<string, Score>>(sampleCounts.map((n) => [n, new Map()]))
    const failures = new Map<string, string[]>()
    let budgetRefused = false
    for (const { model, draws } of drawn) {
      if (!draws) {
        budgetRefused = true
        continue
      }
      for (const n of sampleCounts) scores.get(n)!.set(model, await scoreDraws(draws, n, question, test))
      const codes = draws.flatMap((d) => d.failure ?? [])
      if (codes.length > 0) failures.set(model, codes)
      failedInARow.set(model, codes.length === draws.length ? (failedInARow.get(model) ?? 0) + 1 : 0)
    }
    if (budgetRefused) return { rows: scored, spentUsd: budget.spent, stopped: 'budget' }
    scored.push({
      merchant: test.merchant,
      hasDocument: !!question.underlag?.trim(),
      hasCandidate: question.candidates.length > 0,
      suggestionShown: test.slate.suggestionShown,
      reachable: accountsOnOffer(question.candidates, question.entityType).has(test.account),
      booked: test.vat,
      scores,
      failures,
    })
    opts.onRow?.(scored.length, budget.spent)
    if ([...failedInARow.values()].some((n) => n >= FAILED_ROWS_IN_A_ROW)) return { rows: scored, spentUsd: budget.spent, stopped: 'failures' }
  }
  return { rows: scored, spentUsd: budget.spent, stopped: null }
}

/** The estimated price of one row per model, from the prompt it would get. Calls no model. */
export async function estimateRow(models: readonly string[], question: SelectAccountInput, samples: number): Promise<Map<string, number>> {
  const requests: GenerateStructuredRequest[] = []
  const ask = async (req: GenerateStructuredRequest): Promise<GenerateStructuredResult> => {
    requests.push(req)
    return { value: null, model: '', usage: tokenUsage(0, 0) }
  }
  await selectAccount({ ...question, samples: 1, service: { generateStructured: ask } })
  return new Map(models.map((model) => [model, callEstimateUsd(model, requests[0]) * samples]))
}

// ---------------------------------------------------------------------------
// How large a difference must be
// ---------------------------------------------------------------------------

/** Three models are each compared with today's, so each comparison gets a third of the usual 5 %. */
const CHANCE_LIMIT = 0.05 / (MODELS.length - 1)
/** The normal quantiles of that limit (two-sided) and of finding a real difference four times in five. */
const Z_LIMIT = 2.394
const Z_FOUND = 0.8416
/** The difference worth finding, as a share of the rows. */
const WORTH_FINDING = 0.1
/** How often two models are taken to disagree before any has been asked. */
const EXPECTED_DISAGREEMENT = 0.2

/**
 * How often chance alone gives a difference at least this large, when neither
 * model is better. `byMerchant` holds, per merchant, the rows only one model
 * got right minus the rows only the other did; chance flips each merchant as a
 * whole, since ten receipts from one shop are one decision made ten times.
 * With every merchant seen once this is the sign test.
 */
export function chanceOf(byMerchant: readonly number[]): number {
  let sums = new Map<number, number>([[0, 1]])
  for (const difference of byMerchant) {
    if (difference === 0) continue
    const next = new Map<number, number>()
    for (const [sum, chance] of sums) {
      for (const flipped of [sum + difference, sum - difference]) next.set(flipped, (next.get(flipped) ?? 0) + chance / 2)
    }
    sums = next
  }
  const seen = Math.abs(byMerchant.reduce((sum, difference) => sum + difference, 0))
  return [...sums].reduce((total, [sum, chance]) => (Math.abs(sum) >= seen ? total + chance : total), 0)
}

/** The merchants a test needs to find this difference, when the two models disagree on this share of the rows. */
export function merchantsNeeded(difference: number, disagreement: number): number {
  const disagree = Math.max(disagreement, difference)
  const spread = Z_LIMIT * Math.sqrt(disagree) + Z_FOUND * Math.sqrt(disagree - difference ** 2)
  return Math.ceil(spread ** 2 / difference ** 2)
}

/** Whether these rows can tell a difference worth finding from chance, and in plain words what they can show. */
export function whatRowsCanShow(rows: number, merchants: number, disagreement = EXPECTED_DISAGREEMENT): { enough: boolean; text: string } {
  if (rows === 0) return { enough: false, text: 'There is no row to ask about.' }
  const points = Math.round(WORTH_FINDING * 100)
  const from = `${rows} rows from ${merchants} different merchants (rows from one merchant repeat each other, so merchants are what counts)`
  const needed = merchantsNeeded(WORTH_FINDING, disagreement)
  if (merchants >= needed) return { enough: true, text: `${from}: enough to tell a difference of ${points} points from chance.` }
  const shows = Array.from({ length: 100 }, (_, i) => i + 1).find((p) => merchantsNeeded(p / 100, disagreement) <= merchants)
  const more = Math.ceil((needed * rows) / merchants) - rows
  return {
    enough: false,
    text:
      `${from}: ${shows ? `they can show a difference of about ${shows} points or more` : 'too few to show any difference'}. ` +
      `For ${points} points about ${needed} merchants are needed, roughly ${more} more rows like these.`,
  }
}

// ---------------------------------------------------------------------------
// What is printed: counts, shares, prices and times, never a row
// ---------------------------------------------------------------------------

/** What the background read takes by default (app/api/agent/categorize/cron), which most rows get. */
const BACKGROUND_SAMPLES = 2
const ROWS_A_DAY = 400
const QUESTION = 'Which model is right most often on the account and the VAT together?'

const percent = (part: number, whole: number): string => (whole === 0 ? '-' : `${Math.round((100 * part) / whole)}%`)
const distinctMerchants = (rows: ReadonlyArray<{ merchant: string }>): number => new Set(rows.map((r) => r.merchant)).size

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = sorted.length >> 1
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

/** Rows of cells as aligned columns, the first one to the left. */
function columns(table: string[][]): string[] {
  const widths = table[0].map((_, i) => Math.max(...table.map((cells) => cells[i].length)))
  return table.map((cells) => cells.map((cell, i) => (i === 0 ? cell.padEnd(widths[i]) : cell.padStart(widths[i]))).join('  '))
}

/** The scores at one sample count, on the rows where every model was reached. */
class Scored {
  readonly rows: ScoredRow[]
  readonly unreached: number
  constructor(run: Run, readonly samples: number) {
    this.rows = run.rows.filter((row) => [...row.scores.get(samples)!.values()].every((s) => s.outcome !== 'unreached'))
    this.unreached = run.rows.length - this.rows.length
  }

  of(model: string, rows: readonly ScoredRow[] = this.rows): Score[] {
    return rows.map((row) => row.scores.get(this.samples)!.get(model)!)
  }

  count(model: string, hit: (score: Score) => boolean): number {
    return this.of(model).filter(hit).length
  }

  usdPerDay(model: string): number {
    const scores = this.of(model)
    return (ROWS_A_DAY * scores.reduce((sum, s) => sum + s.costUsd, 0)) / scores.length
  }

  /** The rows only one of the two got right, and how often chance alone gives a gap like it. */
  pair(model: string, other: string, rows: readonly ScoredRow[] = this.rows): { only: number; onlyOther: number; chance: number } {
    const right = (row: ScoredRow, m: string) => row.scores.get(this.samples)!.get(m)!.outcome === 'right'
    const byMerchant = new Map<string, number>()
    let only = 0
    let onlyOther = 0
    for (const row of rows) {
      const difference = Number(right(row, model)) - Number(right(row, other))
      if (difference > 0) only++
      if (difference < 0) onlyOther++
      byMerchant.set(row.merchant, (byMerchant.get(row.merchant) ?? 0) + difference)
    }
    return { only, onlyOther, chance: chanceOf([...byMerchant.values()]) }
  }
}

/** The header of a dry run: the question, and whether these rows can answer it. */
export function plannedHeader(rows: ReadonlyArray<{ merchant: string }>): string[] {
  return [QUESTION, 'Not answered: no model was called.', whatRowsCanShow(rows.length, distinctMerchants(rows)).text]
}

/** The answer in words, before any table. It compares today's model with the best of the others. */
function answerHeader(run: Run, models: readonly string[]): string[] {
  const scored = new Scored(run, BACKGROUND_SAMPLES)
  const { rows } = scored
  if (rows.length === 0) return [QUESTION, 'No verdict: no row was answered by every model.']
  const [today, ...others] = models
  const right = (model: string) => scored.count(model, (s) => s.outcome === 'right')
  const best = others.reduce((a, b) => (right(b) > right(a) ? b : a))
  const { only, onlyOther, chance } = scored.pair(best, today)
  const size = whatRowsCanShow(rows.length, distinctMerchants(rows), (only + onlyOther) / rows.length)
  const shown = rows.filter((r) => r.suggestionShown).length
  const unshown = rows.filter((r) => !r.suggestionShown)
  const unaided = scored.pair(best, today, unshown)

  let verdict: string
  if (chance < CHANCE_LIMIT) {
    verdict = only > onlyOther ? `${best}, by more than chance.` : `Today's model, ${today}, by more than chance${shown > 0 ? ', but it had an edge (below)' : ''}.`
  } else if (size.enough) {
    verdict = 'No clear winner: the difference can be chance, and these rows would most likely have shown one of 10 points.'
  } else {
    verdict = 'No verdict: too few rows to tell the difference from chance.'
  }
  const share = (model: string) => `${right(model)} of ${rows.length} rows (${percent(right(model), rows.length)})`
  const standing =
    right(best) === right(today)
      ? `today's model, ${today}, and ${best}, on ${share(today)} each.`
      : right(best) > right(today)
        ? `${best}, on ${share(best)}. Today's model, ${today}: ${share(today)}.`
        : `today's model, ${today}, on ${share(today)}. The next, ${best}: ${share(best)}.`
  const often = chance < 0.01 ? 'less than 1%' : percent(chance, 1)
  return [
    QUESTION,
    verdict,
    `Most often right on the account, the VAT case and the VAT rate: ${standing}`,
    `Only ${best} was right on ${only} rows, only ${today} on ${onlyOther}. Chance alone gives a gap at least that large ${often} of the time (p ${chance.toFixed(3)}; it must be under ${CHANCE_LIMIT.toFixed(3)} to count, since ${others.length} models are tried).`,
    size.text,
    `Price of ${ROWS_A_DAY} rows a day, ${BACKGROUND_SAMPLES} samples each: ${models.map((m) => `${m} $${scored.usdPerDay(m).toFixed(2)}`).join(', ')} a day.`,
    `Wrong while shown as sure, where one click books it: ${models.map((m) => `${m} ${scored.count(m, (s) => s.sure && s.outcome === 'wrong')} of ${scored.count(m, (s) => s.sure)}`).join(', ')}.`,
    `Today's model has an edge: on ${shown} of the rows the assistant's suggestion was there when the row was booked. ` +
      (unshown.length > 0
        ? `On the other ${unshown.length}, only ${best} was right on ${unaided.only} and only ${today} on ${unaided.onlyOther}.`
        : 'There is no row without one to compare on.'),
  ]
}

const SEGMENTS: ReadonlyArray<[string, (row: ScoredRow) => boolean]> = [
  ['with a document', (r) => r.hasDocument],
  ['without a document', (r) => !r.hasDocument],
  ['with a candidate', (r) => r.hasCandidate],
  ['without a candidate', (r) => !r.hasCandidate],
  ['booked with Swedish VAT', (r) => r.booked === 'domestic'],
  ['booked as EU reverse charge', (r) => r.booked === 'reverse_charge_eu'],
  ['booked as non-EU reverse charge', (r) => r.booked === 'reverse_charge_non_eu'],
  ['booked without VAT', (r) => r.booked === 'none'],
  ['a suggestion was shown before', (r) => r.suggestionShown],
  ['no suggestion was shown before', (r) => !r.suggestionShown],
]

/** The report of a run: the answer in words, then the tables. `models[0]` is the one the others are compared with. */
export function report(run: Run, models: readonly string[], sampleCounts: readonly number[]): string[] {
  if (run.rows.length === 0) return [QUESTION, 'No verdict: no row was scored.']
  const reachable = run.rows.filter((r) => r.reachable).length
  const lines = [
    ...answerHeader(run, models),
    '',
    'The tables. Every model got the same question about each row. Shares are of all rows in the table; "VAT rate" is the right case at the right rate, and "all right" is the account too.',
    `The booked account was among the choices on ${reachable} of ${run.rows.length} rows: no model can pass ${percent(reachable, run.rows.length)} on the account.`,
  ]
  for (const n of sampleCounts) {
    const scored = new Scored(run, n)
    const { rows } = scored
    lines.push('', `${n} ${n === 1 ? 'sample' : 'samples'} per row, rows: ${rows.length}`)
    if (scored.unreached > 0) lines.push(`Rows left out for every model, since one of them could not be reached (a quota, an outage, a time limit): ${scored.unreached}.`)
    if (rows.length === 0) continue
    if (n === 2) lines.push('When two samples differ the first one stands, so the second changes how sure an answer is shown, not which answer it is.')
    const share = (scores: Score[], hit: (s: Score) => boolean) => percent(scores.filter(hit).length, scores.length)
    const unshown = rows.filter((r) => !r.suggestionShown)
    lines.push(
      ...columns([
        ['model', 'account', 'VAT case', 'VAT rate', 'all right', 'wrong', 'review', 'stopped', 'sure: right', 'sure: wrong', `USD/${ROWS_A_DAY} rows`, 'median s', 'only it / only today', 'p', 'the same, no suggestion shown'],
        ...models.map((model) => {
          const scores = scored.of(model)
          const pair = scored.pair(model, models[0])
          const unaided = scored.pair(model, models[0], unshown)
          const isToday = model === models[0]
          return [
            model,
            share(scores, (s) => s.account),
            share(scores, (s) => s.vatCase),
            share(scores, (s) => s.vatRate),
            share(scores, (s) => s.outcome === 'right'),
            share(scores, (s) => s.outcome === 'wrong'),
            share(scores, (s) => s.outcome === 'review'),
            share(scores, (s) => s.outcome === 'stopped'),
            String(scored.count(model, (s) => s.sure && s.outcome === 'right')),
            String(scored.count(model, (s) => s.sure && s.outcome === 'wrong')),
            scored.usdPerDay(model).toFixed(2),
            (median(scores.map((s) => s.ms)) / 1000).toFixed(1),
            isToday ? 'today' : `${pair.only} / ${pair.onlyOther}`,
            isToday ? '' : pair.chance.toFixed(3),
            isToday ? '' : `${unaided.only} / ${unaided.onlyOther}`,
          ]
        }),
      ]),
    )
    lines.push('', 'all right (account, VAT case, VAT rate)')
    lines.push(
      ...columns([
        ['rows', 'n', ...models],
        ...SEGMENTS.map(([name, belongs]) => {
          const part = rows.filter(belongs)
          return [
            name,
            String(part.length),
            ...models.map((model) => {
              const scores = scored.of(model, part)
              if (scores.length === 0) return '-'
              return `${share(scores, (s) => s.outcome === 'right')} (${[share(scores, (s) => s.account), share(scores, (s) => s.vatCase), share(scores, (s) => s.vatRate)].join(', ')})`
            }),
          ]
        }),
      ]),
    )
    const withoutVat = rows.filter((r) => r.booked === 'none')
    if (withoutVat.length > 0) {
      const answers = models.map((model) => {
        const scores = scored.of(model, withoutVat)
        return `${model} ${scores.filter((s) => s.vatAnswer === 'abroad').length} abroad, ${scores.filter((s) => s.vatAnswer === 'none').length} none`
      })
      lines.push(`Booked without VAT (${withoutVat.length}), answered: ${answers.join('; ')}`)
    }
  }
  const failures = new Map<string, number>()
  for (const row of run.rows) {
    for (const [model, codes] of row.failures) for (const code of codes) failures.set(`${model}: ${code}`, (failures.get(`${model}: ${code}`) ?? 0) + 1)
  }
  if (failures.size > 0) lines.push('', 'Calls without an answer:', ...[...failures].map(([what, count]) => `  ${what} (${count})`))
  return lines
}
