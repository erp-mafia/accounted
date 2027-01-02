import type { SupabaseClient } from '@supabase/supabase-js'
import { booksCurrentTax, isEntityType, resolveCompanyEntityType } from '@/lib/company/entity-type'
import { fiscalPeriodForBooking } from '@/lib/bookkeeping/booking-period'
import { CREATE_FISCAL_YEAR_SV, EXTEND_FIRST_FISCAL_YEAR_SV } from '@/lib/errors/missing-fiscal-year'
import { getEarliestFiscalPeriodStart } from '@/lib/core/bookkeeping/period-service'
import { getBASReference } from '@/lib/bookkeeping/bas-reference'
import { roundOre } from '@/lib/money'
import { dbError } from '@/lib/errors/db-error'
import { toError } from '@/lib/errors/to-error'
import {
  SKATTEKONTO_ACCOUNT_DEFAULT,
  resolveSkattekontoAccount,
  type SkattekontoLedgerAccount,
} from '@/lib/skatteverket/skattekonto-account'
import { assertSkattekontoInBooks, skattekontoMayStayOutsideBooks } from '@/lib/company/skattekonto-in-books'
import { KRONOFOGDEN_ROW_REFUSAL, isKronofogdenOnlyRow } from '@/lib/skatteverket/skattekonto-open-rows'
import { resolvePrimaryBankAccount } from '@/lib/bookkeeping/settlement-account'
import { createLogger } from '@/lib/logger'
import { cancelOrphanedEntry } from '@/lib/bookkeeping/engine'
import { isLockDateRefusal, isPeriodLockRefusal } from '@/lib/errors/get-structured-error'
import { linkOpenBankRowsToVoucher } from '@/lib/reconciliation/voucher-bank-link'
import { accountBalanceThrough } from '@/lib/bookkeeping/account-balance'
import {
  getSkattekontoReconciliationStatus,
  skattekontoPlannedHolds,
  type SkattekontoLedgerCover,
  type SkattekontoPlannedHold,
} from '@/lib/reconciliation/skattekonto-reconciliation'
import { isCashAccount } from '@/lib/transactions/skattekonto-tax-accounts'
import { formatCurrency } from '@/lib/utils'
import { VAT_REFUND_ACCOUNT, VAT_ROUNDING_ACCOUNT, VAT_SETTLEMENT_ACCOUNT } from '@/lib/reports/vat-settlement'
import { SALARY_ACCOUNTS } from '@/lib/salary/account-mapping'
import {
  findAvgifterLiabilityAccount,
  findAvgifterLiabilityAccounts,
} from '@/lib/salary/agi/avgifter-liability-account'
import { FINAL_TAX_SEED_ACCOUNT, sameTaxEventAccounts } from '@/lib/transactions/skattekonto-tax-accounts'
import {
  findTaxEventAccounts,
  findYearTaxLiabilityAccount,
  taxEventSide,
  type TaxEvent,
  type TaxEventAccounts,
} from './tax-event-account'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { PINNED_JURISDICTION, resolveAccountRole } from '@/lib/bookkeeping/account-roles'
import { buildRotRutPayoutLines, type RotRutPayoutLeg } from '@/lib/bookkeeping/rot-rut-entries'
import { installmentOutputVat } from '@/lib/bookkeeping/invoice-lines'
import { readOpenRotRutPayoutRequests } from '@/lib/invoices/rot-rut-payout-candidates'
import { findRotRutPayoutMatch } from '@/lib/invoices/rot-rut-payout-matching'
import { getPayoutRecognition } from '@/lib/invoices/rot-rut-payout-recognition'
import { getPayoutOreRounding } from '@/lib/invoices/rot-rut-receivable'
import { attachRotRutPayoutVoucher, releaseRotRutPayoutVoucher } from '@/lib/invoices/rot-rut-settle'
import {
  findLedgerTwinCandidates,
  findLedgerTwinCandidatesForIds,
  type LedgerTwinProbe,
  type SkattekontoMatchCandidate,
} from './skattekonto-match'
import {
  findDirectLedgerHolders,
  findDirectLedgerHoldersForIds,
  sameCounterLine,
  type SkattekontoCounterLine,
} from './skattekonto-direct'
import type {
  CreateJournalEntryInput,
  CreateJournalEntryLineInput,
  EntityType,
  JournalEntry,
} from '@/types'
import type {
  SkattekontoBatchResult,
  SkattekontoBatchRowResult,
  SkattekontoBookingErrorCode,
  SkattekontoBookingGate,
  SkattekontoBookingSuggestion,
  SkattekontoLedgerCoverInfo,
  SkattekontoLedgerTwin,
} from '@/types/skatteverket'
import { todayIsoStockholm } from '@/lib/dates/iso'
import type { LinkBasisColumns } from '@/lib/links/link-basis'
import { linkBasisColumns } from '@/lib/links/stamp'
import { thrownRefusal } from '@/lib/pending-operations/thrown-refusal'
import { mappingVersion } from '@/lib/posting/mapping-version'
import { postingPort } from '@/lib/posting/port'
import type { BusinessEventDraft } from '@/lib/posting/types'

/**
 * Per-row "Bokför" helper.
 *
 * Loads counter-account rules from `skattekonto_rules` (system seeds + per-company
 * overrides), picks the first match by priority, and creates a DRAFT journal entry
 * via the bookkeeping engine. The user reviews and commits the draft in
 * /bookkeeping/[id].
 *
 * Sign convention (BAS 1630, Skattekonto; 2012 for an enskild firma that runs
 * the skattekonto in eget kapital, lib/skatteverket/skattekonto-account.ts,
 * read as ctx.account):
 *   beloppSkatteverket > 0  (credit on tax account, e.g. payment in)
 *     → Debit 1630, Credit counter-account
 *   beloppSkatteverket < 0  (debit on tax account, e.g. F-tax charge)
 *     → Credit 1630, Debit counter-account
 *
 * A granted anstånd ending ("Tillfälligt betalningsanstånd upphör") has no
 * rule row: its counter account depends on the ledger. It clears 2852 when the
 * company booked the anstånd there, and otherwise needs no booking
 * (resolveDeferralEnded). The anstånd's own fee and its grant keep the rules.
 */

/**
 * Sentinel emitted by system rules for inbetalning / utbetalning: resolves to the
 * company's primary bank account at runtime (resolvePrimaryBankAccount).
 */
const PRIMARY_SEK_SENTINEL = '__PRIMARY_SEK__'

const log = createLogger('skatteverket/skattekonto-booking')

export type { EntityType } from '@/types'

interface SkattekontoRuleRow {
  id: string
  /** NULL for a system seed rule, the company id for a company's own rule. */
  company_id?: string | null
  priority: number
  pattern: string
  amount_min: number | null
  amount_max: number | null
  company_type: 'aktiebolag' | 'enskild_firma' | 'all'
  counter_account: string
  counter_account_ef: string | null
  label: string | null
  active: boolean
  /** Rule only applies to an enskild firma when the company is
   *  employer_registered (migration 20260819200100). An AB is unaffected. */
  requires_employer: boolean
}

export class SkattekontoBookingError extends Error {
  constructor(
    message: string,
    public readonly code: SkattekontoBookingErrorCode,
    /** The verifikat that already carry the event (LEDGER_TWIN_EXISTS only). */
    public readonly ledgerTwins?: SkattekontoLedgerTwin[],
    /** The unlinked verifikat that already hold the event (LEDGER_COVER_EXISTS only). */
    public readonly ledgerCover?: SkattekontoLedgerCoverInfo,
    /** The verifikat that hold the event without the skattekonto (LEDGER_DIRECT_EXISTS only). */
    public readonly ledgerDirect?: SkattekontoLedgerTwin[],
  ) {
    super(message)
    this.name = 'SkattekontoBookingError'
  }
}

export interface CounterAccountMatch {
  account: string
  label: string
  /**
   * Only on a VAT refund that clears 1650 (resolveVatRefundCounterAccount):
   * the refund minus the 1650 receivable, at most 1 kr either way, booked on
   * 3740 öresavrundning. Positive = credit 3740, negative = debit 3740. The
   * counter account then takes the receivable, not the refund.
   */
  oreRounding?: number
  /**
   * Only on a rot/rut set-off under kontantmetoden that pays one open
   * begäran (resolveRotRutSetOffCounterAccount): the payout leg. The
   * verifikat then books the payout's own lines with the skattekonto as the
   * money-in account (buildRotRutPayoutLines) instead of one counter line,
   * and the booking marks the begäran paid.
   */
  rotRutPayout?: RotRutPayoutLeg
}

/**
 * Reads an account's balance (debit minus credit) up to an event date, today
 * without one (null on a failed read, for a reader that suggests). A list's
 * reader also counts what its earlier suggestions would move; `ledgerOnly`
 * asks for the ledger alone.
 */
type LedgerBalanceReader = (
  account: string,
  eventDate: string | undefined,
  options?: { ledgerOnly?: boolean },
) => Promise<number | null>

/**
 * An account's balance on the event date (today without one): the 1650
 * receivable a VAT refund clears, the 2852 anstånd an ended anstånd clears,
 * the tax on 2512 a slutlig skatt clears. Floored at the latest ingående balans like every other balance reader: an
 * IB restates the earlier years whose detail stays in the ledger, so an
 * unfloored sum counts them twice and would keep "finding" a receivable that
 * a refund already cleared.
 *
 * A failed floor or sum read: a reader that only suggests ('unknown') answers
 * null, and the suggestion keeps what the rules answer. A reader behind a
 * booking ('stop') throws: the rule's account in place of an unread 1650 would
 * post the refund to 2650 and leave the receivable open in a verifikat that
 * cannot change.
 */
function readLedgerBalance(
  supabase: SupabaseClient,
  companyId: string,
  onFailedRead: 'stop' | 'unknown',
): LedgerBalanceReader {
  return async (account, eventDate) => {
    let balance: number | null
    try {
      balance = await accountBalanceThrough(supabase, companyId, account, eventDate ?? todayIsoStockholm())
    } catch (err) {
      log.warn('skattekonto: account balance could not be read', {
        companyId,
        account,
        onFailedRead,
        error: err instanceof Error ? err.message : String(err),
      })
      balance = null
    }
    if (balance === null && onFailedRead === 'stop') {
      throw new SkattekontoBookingError(
        `Saldot på konto ${account} kunde inte läsas, så motkontot kan inte avgöras. Försök igen om en stund.`,
        'SKATTEKONTO_LEDGER_READ_FAILED',
      )
    }
    return balance
  }
}

/**
 * The largest gap between the refund and the 1650 receivable that is booked
 * as rounding. A declaration filed from here now carries the settlement's own
 * whole-krona net (rutorToMomsuppgift takes it from buildFiledAmounts), so
 * the two agree. The gap remains for the periods filed before that: the
 * integration then rounded each ruta to the nearest krona while the
 * momsavräkning dropped the öre, so Skatteverket's refund can differ from the
 * receivable by a krona. It also covers a declaration typed in by hand with
 * other whole-krona amounts. The settlement itself puts its rounding on 3740.
 * A larger gap is no rounding: such a refund keeps the rule's account.
 */
const VAT_REFUND_ROUNDING_LIMIT = 1

/** Re-assessments of an earlier period keep the rule's account. */
const VAT_DECISION_TEXT = /ompröv|beslut/i

/**
 * The counter-account for a VAT refund (agent feedback seq 975032).
 *
 * The seed rule books every moms event on 2650, both signs. But the
 * momsavräkning (lib/reports/vat-settlement.ts) puts a net receivable on 1650,
 * so when Skatteverket then credits the skattekonto (a positive event),
 * crediting 2650 leaves 1650 open and shows a VAT debt on 2650 that does not
 * exist. When 1650 holds a debit balance on the event date that matches the
 * refund within 1 kr, the refund clears it instead: 1650 takes the receivable
 * and the gap goes to 3740 öresavrundning (oreRounding), the convention the
 * settlement uses for its own rounding. Everything else keeps the rule's
 * account: a debit event (VAT charged), an omprövning or beslut, a company's
 * own rule (only the system seed is re-routed), a failed balance read, an
 * empty 1650, and a gap above 1 kr either way.
 */
async function resolveVatRefundCounterAccount(
  match: CounterAccountMatch,
  seedRule: boolean,
  belopp: number | undefined,
  transaktionstext: string,
  eventDate: string | undefined,
  readBalance: LedgerBalanceReader,
): Promise<CounterAccountMatch> {
  if (!seedRule || match.account !== VAT_SETTLEMENT_ACCOUNT) return match
  if (belopp === undefined || !(belopp > 0)) return match
  if (VAT_DECISION_TEXT.test(transaktionstext)) return match
  const receivable = await readBalance(VAT_REFUND_ACCOUNT, eventDate)
  if (receivable === null || !(receivable > 0)) return match
  const gap = roundOre(belopp - receivable)
  if (Math.abs(gap) > VAT_REFUND_ROUNDING_LIMIT) return match
  const label = getBASReference(VAT_REFUND_ACCOUNT)?.account_name ?? 'Momsfordran'
  return gap === 0
    ? { account: VAT_REFUND_ACCOUNT, label }
    : { account: VAT_REFUND_ACCOUNT, label, oreRounding: gap }
}

/** Skatteverket's text when a granted anstånd ends and the deferred amount is charged to the skattekonto. */
const DEFERRAL_ENDED_TEXT = /tillfälligt betalningsanstånd upphör/i

/** BAS 2852 Anståndsbelopp: where a granted anstånd is split out of the skattekonto balance. */
const TAX_PAYMENT_DEFERRAL = resolveAccountRole(PINNED_JURISDICTION, 'tax_payment_deferral')

/**
 * Why an ended anstånd needs no booking, in Swedish, shown as is: the booking
 * refusal, and the MCP tool's. The list's hint says the same (sv.json
 * deferral_not_booked_hint).
 */
export function deferralNotBookedMessage(transaktionstext: string): string {
  return (
    `"${transaktionstext}": konto ${TAX_PAYMENT_DEFERRAL} har inget anståndsbelopp den dagen, så anståndet ` +
    'har inte bokförts där. Har det inte bokförts alls behövs ingen bokföring när det upphör, och raden kan ignoreras.'
  )
}

/**
 * An ended anstånd ("Tillfälligt betalningsanstånd upphör"), the outcome when
 * no rule matched its text. Skatteverket charges the deferred amount back to
 * the skattekonto (a debit event). A company that booked the anstånd moved it
 * from the skattekonto to 2852 Anståndsbelopp (skill
 * swedish-daily-bookkeeping, skattekonto-and-owner.md §1.2), so the charge
 * clears 2852: D 2852 / K the skattekonto account, when 2852 holds a credit
 * balance that covers the amount both on the event date and today (an ending
 * dated later and already booked has taken its part of the anstånd). With
 * nothing on 2852 in the ledger on the event date the anstånd was not booked
 * there, and if it was not booked at all its end needs no booking either: the
 * 'deferral_not_booked' outcome, which tells the user so and offers the ignore
 * action. Everything else stays 'none', as before: another text, a credit
 * event, 2852 covering only part of the amount, and a failed read on a
 * reader that suggests (a booking's reader throws instead, readLedgerBalance).
 */
async function resolveDeferralEnded(
  event: { transaktionstext: string; belopp: number | undefined; transaktionsdatum: string | undefined },
  readBalance: LedgerBalanceReader,
): Promise<RuleMatchOutcome> {
  if (!DEFERRAL_ENDED_TEXT.test(event.transaktionstext)) return { kind: 'none' }
  if (event.belopp === undefined || !(event.belopp < 0)) return { kind: 'none' }
  // 2852 is a liability: what it holds is its credit balance.
  const onDate = await readBalance(TAX_PAYMENT_DEFERRAL, event.transaktionsdatum)
  if (onDate === null) return { kind: 'none' }
  if (!(roundOre(-onDate) > 0)) {
    // Nothing left on the event date. "Not booked" is the ledger's answer
    // alone: an earlier suggestion on the same list that takes the anstånd
    // leaves this row to the user, never to the ignore advice.
    const ledger = await readBalance(TAX_PAYMENT_DEFERRAL, event.transaktionsdatum, { ledgerOnly: true })
    if (ledger === null || roundOre(-ledger) > 0) return { kind: 'none' }
    return { kind: 'deferral_not_booked' }
  }
  const today = await readBalance(TAX_PAYMENT_DEFERRAL, undefined)
  if (today === null) return { kind: 'none' }
  const deferred = roundOre(-Math.max(onDate, today))
  if (deferred >= roundOre(-event.belopp)) {
    return {
      kind: 'match',
      match: {
        account: TAX_PAYMENT_DEFERRAL,
        label: getBASReference(TAX_PAYMENT_DEFERRAL)?.account_name ?? 'Anståndsbelopp',
      },
      seedRule: true,
      words: [DEFERRAL_ENDED_TEXT.source],
    }
  }
  return { kind: 'none' }
}

/** The account a company's avgifter liability sits on at an event date (null: unknown), memoized per date. */
interface AvgifterLiabilityReader {
  (eventDate: string | undefined): Promise<string | null>
  /**
   * Reads every one of `eventDates` not read yet in one read
   * (findAvgifterLiabilityAccounts), so the calls after it wait for nothing:
   * a list primes its page's dates, a single event only calls.
   */
  prime(eventDates: Array<string | undefined>): Promise<void>
}

function readAvgifterLiabilityAccount(supabase: SupabaseClient, companyId: string): AvgifterLiabilityReader {
  const byDate = new Map<string, Promise<string | null>>()
  const read = (eventDate: string | undefined) => {
    const cutoffDate = eventDate ?? todayIsoStockholm()
    let pending = byDate.get(cutoffDate)
    if (!pending) {
      pending = findAvgifterLiabilityAccount(supabase, companyId, cutoffDate)
      byDate.set(cutoffDate, pending)
    }
    return pending
  }
  const prime = async (eventDates: Array<string | undefined>) => {
    const today = todayIsoStockholm()
    const unread = [...new Set(eventDates.map((d) => d ?? today))].filter((d) => !byDate.has(d))
    if (unread.length === 0) return
    const all = findAvgifterLiabilityAccounts(supabase, companyId, unread)
    for (const d of unread) {
      const pending = all.then((accounts) => accounts.get(d) ?? null)
      // A failed read reaches the caller through `await all` below, and
      // whoever reads `pending` later still gets it: this only marks it handled.
      pending.catch(() => undefined) // safe: the failure is rethrown by `await all`
      byDate.set(d, pending)
    }
    await all
  }
  return Object.assign(read, { prime })
}

/** Whether a rule's account gives way to the one the company's avgifter liability sits on. */
function followsAvgifterLiability(match: CounterAccountMatch, seedRule: boolean): boolean {
  return seedRule && match.account === SALARY_ACCOUNTS.AVGIFTER_LIABILITY
}

/**
 * The counter-account for an arbetsgivaravgift event (accounted#68).
 *
 * The seed rule books every avgift event on 2731, the account the salary
 * module credits. A company whose payroll books the liability on the group
 * account 2730 instead (another payroll system, or the SIE history it
 * brought) then got every draw on 2731 while the liability sat on 2730: the
 * two accounts drifted apart with opposite balances, right only in sum. So
 * the seed rule's 2731 follows the account the company's own liability was
 * last booked on before the event (findAvgifterLiabilityAccount). Everything
 * else keeps the rule's account: a company's own rule, no liability booking
 * in the lookback, both accounts on the newest date, and a failed read.
 */
async function resolveAvgifterLiabilityCounterAccount(
  match: CounterAccountMatch,
  seedRule: boolean,
  eventDate: string | undefined,
  readLiabilityAccount: AvgifterLiabilityReader,
): Promise<CounterAccountMatch> {
  if (!followsAvgifterLiability(match, seedRule)) return match
  const account = await readLiabilityAccount(eventDate)
  if (!account || account === match.account) return match
  return { ...match, account }
}

/** The accounts a charge and a credit of a tax event follow at an event date, memoized per event and date. */
interface TaxEventAccountReader {
  (eventDate: string | undefined, event: TaxEvent): Promise<TaxEventAccounts>
  /** Reads every one of `eventDates` not read yet in one read (findTaxEventAccounts). */
  prime(eventDates: Array<string | undefined>, event: TaxEvent): Promise<void>
}

function readTaxEventAccount(supabase: SupabaseClient, companyId: string): TaxEventAccountReader {
  const byKey = new Map<string, Promise<TaxEventAccounts>>()
  const none: TaxEventAccounts = { charge: null, credit: null }
  const keyOf = (date: string, event: TaxEvent) => `${date}|${event.accounts.join(',')}|${event.words.join(',')}`
  const prime = async (eventDates: Array<string | undefined>, event: TaxEvent) => {
    const today = todayIsoStockholm()
    const unread = [...new Set(eventDates.map((d) => d ?? today))].filter((d) => !byKey.has(keyOf(d, event)))
    if (unread.length === 0) return
    // findTaxEventAccounts answers every date, null on a failed read: it never rejects.
    const all = findTaxEventAccounts(supabase, companyId, event, unread)
    for (const d of unread) byKey.set(keyOf(d, event), all.then((accounts) => accounts.get(d) ?? none))
    await all
  }
  const read = async (eventDate: string | undefined, event: TaxEvent) => {
    const date = eventDate ?? todayIsoStockholm()
    await prime([date], event)
    return (await byKey.get(keyOf(date, event))) ?? none
  }
  return Object.assign(read, { prime })
}

/**
 * The tax event a seed rule's account shares with another account
 * (sameTaxEventAccounts: debiterad preliminärskatt on 2518 or 2510), with the
 * rule's own words. Null for a company's own rule, which chose its account,
 * and for every account that has no such twin.
 */
function taxEventToFollow(outcome: RuleMatchOutcome): TaxEvent | null {
  if (outcome.kind !== 'match' || !outcome.seedRule) return null
  const accounts = sameTaxEventAccounts(outcome.match.account)
  return accounts.length > 1 ? { accounts, words: outcome.words } : null
}

/**
 * The counter-account for a tax event two accounts can hold: the seed rule's
 * account follows the company's own bookings of the event
 * (tax-event-account.ts). A charge, and a debitering lowered during the
 * year, go where the latest charge went; the credit (Skatteverket's
 * "Tillgodoförd debiterad preliminärskatt", taxEventSide) clears the account
 * the charges of the year it closes sit on. Everything else keeps the rule's
 * account: no booking in the lookback, both accounts on the deciding date,
 * and a failed read.
 */
async function resolveTaxEventCounterAccount(
  match: CounterAccountMatch,
  event: TaxEvent | null,
  transaktionstext: string,
  belopp: number | undefined,
  eventDate: string | undefined,
  readAccount: TaxEventAccountReader,
): Promise<CounterAccountMatch> {
  if (!event || !event.accounts.includes(match.account)) return match
  const accounts = await readAccount(eventDate, event)
  const account = accounts[taxEventSide(transaktionstext, belopp)]
  if (!account || account === match.account) return match
  return { ...match, account }
}

/** The one account the company's bokslut books the year's tax on, before an event date (null: unknown), memoized per date. */
type YearTaxLiabilityReader = (eventDate: string | undefined) => Promise<string | null>

function readYearTaxLiabilityAccount(supabase: SupabaseClient, companyId: string): YearTaxLiabilityReader {
  const byDate = new Map<string, Promise<string | null>>()
  return (eventDate) => {
    const date = eventDate ?? todayIsoStockholm()
    let pending = byDate.get(date)
    if (!pending) {
      pending = findYearTaxLiabilityAccount(supabase, companyId, date)
      byDate.set(date, pending)
    }
    return pending
  }
}

/**
 * The counter-account for a "Slutlig skatt" event. The seed rule clears the
 * year's tax on 2512; a company whose bokslut books it on 2510 then got 2512
 * in debit and 2510 left in credit by the same tax, right only in sum. So the
 * seed's 2512 gives way to the account the bokslut books it on
 * (findYearTaxLiabilityAccount), but only while 2512 itself holds no tax to
 * clear on the event date: a credit there (an ingående balans, a tax moved to
 * it) is what the charge is for. Everything else keeps the rule's account: a
 * company's own rule, an enskild firma's 2013, no year's tax in the lookback
 * or one on both accounts, and a failed read of the verifikat.
 */
async function resolveFinalTaxCounterAccount(
  match: CounterAccountMatch,
  seedRule: boolean,
  eventDate: string | undefined,
  readAccount: YearTaxLiabilityReader,
  readBalance: LedgerBalanceReader,
): Promise<CounterAccountMatch> {
  if (!seedRule || match.account !== FINAL_TAX_SEED_ACCOUNT) return match
  const account = await readAccount(eventDate)
  if (!account || account === match.account) return match
  const balance = await readBalance(FINAL_TAX_SEED_ACCOUNT, eventDate)
  if (balance === null || balance < 0) return match
  return { ...match, account }
}

/** The receivable a rot/rut payout clears (1513 in the SE pack), the kvittning seed rule's account. */
const ROT_RUT_RECEIVABLE = resolveAccountRole(PINNED_JURISDICTION, 'rot_rut_receivable')

/**
 * What a rot/rut set-off pays: the payout leg of the one open begäran it
 * matches, 'refuse' when the payout cannot be split per invoice or a read
 * failed, null when the rule's 1513 stands.
 */
type RotRutSetOffReader = (event: {
  belopp: number
  transaktionsdatum: string
  transaktionstext: string
}) => Promise<RotRutPayoutLeg | 'refuse' | null>

/**
 * The payout behind a "Kvittning av utbetalning för rot- och rutarbeten"
 * (#93). Under kontantmetodens two steps (rot-rut-payout-recognition.ts) the
 * customer's payment left Skatteverket's share unbooked and 1513 holds
 * nothing, so crediting 1513 for the set-off drives it negative and never
 * books the share's försäljning and moms. The set-off is the payout itself,
 * received on the skattekonto: it books exactly what the settle flow books
 * for a payout (getPayoutOreRounding, getPayoutRecognition, then
 * buildRotRutPayoutLines), against the begäran the bank matcher would pick
 * for the amount (findRotRutPayoutMatch: exactly one open begäran expecting
 * it). Only on positive evidence, as the payout: faktureringsmetoden, no or
 * several matching begäran, or no invoice on the two steps keep the rule's
 * 1513. A partial beslut over several invoices without per-invoice amounts
 * refuses ('refuse'): never guessed, and so does a failed read of the method,
 * the begäran or the payout (1513 would be a guess there too). The accounting
 * method is read once; the open begäran fresh per row, so a batch never
 * books one begäran twice.
 */
function readRotRutSetOff(supabase: SupabaseClient, companyId: string): RotRutSetOffReader {
  let method: Promise<string | null> | null = null
  return async (event) => {
    if (!(event.belopp > 0)) return null
    method ??= Promise.resolve(
      supabase.from('company_settings').select('accounting_method').eq('company_id', companyId).maybeSingle(),
    ).then(
      ({ data, error }) => {
        if (error) throw error
        return (data as { accounting_method?: string | null } | null)?.accounting_method ?? null
      },
    )
    try {
      if ((await method) !== 'cash') return null
      const match = findRotRutPayoutMatch(
        { amount: event.belopp, currency: 'SEK', description: event.transaktionstext },
        await readOpenRotRutPayoutRequests(supabase, companyId),
      )
      if (!match) return null
      const request = match.request
      const amount = roundOre(event.belopp)
      const [ore, recognition] = await Promise.all([
        amount >= Number(request.requested_total)
          ? getPayoutOreRounding(supabase, companyId, request, amount)
          : Promise.resolve({ rounding: 0, invoiceCount: 0 }),
        getPayoutRecognition(supabase, companyId, request, amount, event.transaktionsdatum),
      ])
      if (!recognition.ok) return 'code' in recognition ? 'refuse' : null
      if (!recognition.recognition) return null
      return {
        requestId: request.id,
        requestName: request.name,
        deductionType: request.deduction_type,
        amount,
        oreRounding: ore.rounding,
        invoiceCount: ore.invoiceCount,
        recognition: { amount: recognition.recognition.amount, lines: recognition.recognition.lines },
      }
    } catch (err) {
      // An unread method, begäran or payout is no evidence either way: the
      // rule's 1513 would be a guess, so the row gets no account (as a payout
      // that cannot be split), never 1513 on a failed read.
      log.warn('rot/rut set-off could not be read; no counter account is guessed', {
        companyId,
        error: err instanceof Error ? err.message : String(err),
      })
      return 'refuse'
    }
  }
}

/**
 * The seed kvittning rule's 1513, re-routed to the payout of its begäran
 * under kontantmetoden (readRotRutSetOff). Everything else keeps the rule's
 * account: a company's own rule, another account, a debit event, and no
 * payout found.
 */
async function resolveRotRutSetOffCounterAccount(
  match: CounterAccountMatch,
  seedRule: boolean,
  event: { transaktionstext: string; belopp: number | undefined; transaktionsdatum: string | undefined },
  readSetOff: RotRutSetOffReader,
): Promise<CounterAccountMatch | 'refuse'> {
  if (!seedRule || match.account !== ROT_RUT_RECEIVABLE) return match
  if (event.belopp === undefined || !(event.belopp > 0) || !event.transaktionsdatum) return match
  const leg = await readSetOff({
    belopp: event.belopp,
    transaktionsdatum: event.transaktionsdatum,
    transaktionstext: event.transaktionstext,
  })
  if (leg === 'refuse') return 'refuse'
  return leg ? { ...match, rotRutPayout: leg } : match
}

/**
 * Find the counter-account for a Skatteverket transaktionstext by consulting
 * `skattekonto_rules` (system seeds + per-company overrides). Returns null when
 * no rule matches: the booking flow surfaces NO_COUNTER_ACCOUNT to the user.
 *
 * Rules are matched in priority order (lower numeric priority first), and for each
 * rule the `pattern` is split on commas to produce a list of lowercase substrings;
 * any substring contained in the normalized text wins.
 */
// Defence-in-depth check for any interpolation site. PostgREST .or() takes a
// raw filter string, so we refuse company ids that aren't plain ASCII safe
// characters (letters, digits, dash, underscore). The id should already be a
// UUID at this call site, but rejecting anything else keeps the .or()
// expression literal regardless of upstream bugs (ASVS V4.5).
const SAFE_ID_PATTERN = /^[a-zA-Z0-9_-]+$/

// Explicit column projection: narrower than select('*'); ensures we don't
// ship override metadata we don't need to the application layer (SOC 2
// CC6.1, ISO 27001 A.8.5 least-privilege data access).
const SKATTEKONTO_RULE_COLUMNS =
  'id, company_id, priority, pattern, amount_min, amount_max, company_type, counter_account, counter_account_ef, label, active, requires_employer'

/**
 * Result of walking the rules for one transaktionstext.
 *
 * 'employer_gated' means a rule DID match the text, but it is flagged
 * requires_employer and the company is an enskild firma without
 * employer_registered: "Avdragen skatt" on the owner's personal skattekonto
 * is then almost always A-skatt an outside employer withheld from the
 * owner's private salary, not the firm's payroll liability, so auto-booking
 * 2710 would fabricate a liability. Matching stops (no weaker rule may
 * catch the text); the caller surfaces the NO_COUNTER_ACCOUNT path with a
 * distinct hint.
 */
type RuleMatchOutcome =
  | {
      kind: 'match'
      match: CounterAccountMatch
      /** The rule is a system seed (company_id NULL), not the company's own. */
      seedRule: boolean
      /** The rule's pattern words, lowercase: what makes a text this event. */
      words: string[]
    }
  | { kind: 'employer_gated' }
  /**
   * An ended anstånd while 2852 holds no anstånd (resolveDeferralEnded): no
   * booking is needed when the anstånd was never booked, so the caller
   * surfaces the NO_COUNTER_ACCOUNT path with that hint.
   */
  | { kind: 'deferral_not_booked' }
  | { kind: 'none' }

/**
 * Pure core matcher shared by every suggestion/booking path: walk the
 * priority-ordered rules and return the first match. The returned account may
 * still be the __PRIMARY_SEK__ sentinel; callers resolve it against
 * cash_accounts (so the DB round trip stays out of the pure matcher).
 */
/**
 * A rule authored for `aktiebolag` describes juridisk-person tax mechanics
 * (bolagsskatt, preliminärskatt on 2518, arbetsgivaravgifter), which an
 * ekonomisk förening shares (IL 65 kap. 10 §); an `enskild_firma` rule keys
 * on the owner's private tax and stays with that form. Unknown forms match
 * `all` only.
 */
function ruleAppliesToForm(companyType: SkattekontoRuleRow['company_type'], entityType: EntityType): boolean {
  if (companyType === 'all' || companyType === entityType) return true
  return (
    isEntityType(companyType) && booksCurrentTax(companyType) && isEntityType(entityType) && booksCurrentTax(entityType)
  )
}

function matchSkattekontoRule(
  rules: SkattekontoRuleRow[],
  transaktionstext: string,
  entityType: EntityType,
  belopp?: number,
  employerRegistered = false,
): RuleMatchOutcome {
  const normalized = transaktionstext.toLowerCase()
  const absBelopp = belopp === undefined ? null : Math.abs(belopp)

  for (const rule of rules) {
    if (!ruleAppliesToForm(rule.company_type, entityType)) {
      continue
    }

    if (absBelopp !== null) {
      if (rule.amount_min !== null && absBelopp < Number(rule.amount_min)) continue
      if (rule.amount_max !== null && absBelopp > Number(rule.amount_max)) continue
    }

    const patterns = rule.pattern
      .split(',')
      .map(p => p.trim().toLowerCase())
      .filter(p => p.length > 0)

    if (!patterns.some(p => normalized.includes(p))) continue

    // An enskild firma shares the owner's skattekonto, which also carries
    // the owner's private taxes (skattekontoMayStayOutsideBooks says so).
    const sharesOwnersSkattekonto = isEntityType(entityType) && skattekontoMayStayOutsideBooks(entityType)

    // Employer gate: the rule matched, but for a non-employer EF the safe
    // outcome is NO counter account (manual review or ignore), never 2710.
    // An AB, and an employer-registered EF, keep the rule's account.
    if (
      rule.requires_employer &&
      sharesOwnersSkattekonto &&
      !employerRegistered
    ) {
      return { kind: 'employer_gated' }
    }

    const account =
      sharesOwnersSkattekonto && rule.counter_account_ef
        ? rule.counter_account_ef
        : rule.counter_account

    return {
      kind: 'match',
      match: {
        account,
        label: rule.label ?? transaktionstext,
      },
      seedRule: rule.company_id == null,
      words: patterns,
    }
  }

  return { kind: 'none' }
}

/** The active rules for a company (system seeds + overrides), priority order. */
async function fetchSkattekontoRules(
  supabase: SupabaseClient,
  companyId: string,
): Promise<SkattekontoRuleRow[]> {
  const { data: rules, error } = await supabase
    .from('skattekonto_rules')
    .select(SKATTEKONTO_RULE_COLUMNS)
    .eq('active', true)
    .or(`company_id.eq.${companyId},company_id.is.null`)
    .order('priority', { ascending: true })
    .order('id', { ascending: true })

  // A failed read is not "no rules": every row would read as matching none.
  if (error) throw dbError(error, 'skattekonto_rules read failed')
  return (rules ?? []) as SkattekontoRuleRow[]
}

export async function guessCounterAccount(
  supabase: SupabaseClient,
  companyId: string,
  transaktionstext: string,
  entityType: EntityType,
  belopp?: number,
  // Whether (company_settings.employer_registered ?? pays_salaries) is true.
  // Defaults false: the safe side of the requires_employer gate for an EF.
  employerRegistered = false,
  // The event's transaktionsdatum: the cutoff for the 1650 balance that
  // decides where a VAT refund goes (resolveVatRefundCounterAccount).
  eventDate?: string,
): Promise<CounterAccountMatch | null> {
  if (!SAFE_ID_PATTERN.test(companyId)) {
    // The caller is supposed to pass a validated company id (from
    // requireCompanyId). Refuse rather than interpolate an unknown string
    // into the PostgREST filter: the .or() string parser is forgiving and
    // we don't want to depend on it for safety.
    return null
  }

  const rules = await fetchSkattekontoRules(supabase, companyId)
  if (rules.length === 0) return null

  const outcome = await resolveCounterAccount(
    {
      rules,
      entityType,
      employerRegistered,
      resolvePrimarySek: () => resolvePrimaryBankAccount(supabase, companyId, log),
      readAvgifterLiability: readAvgifterLiabilityAccount(supabase, companyId),
      readTaxEventAccount: readTaxEventAccount(supabase, companyId),
      readYearTaxLiability: readYearTaxLiabilityAccount(supabase, companyId),
      readRotRutSetOff: readRotRutSetOff(supabase, companyId),
    },
    { transaktionstext, belopp, transaktionsdatum: eventDate },
    readLedgerBalance(supabase, companyId, 'unknown'),
  )
  return outcome.kind === 'match' ? outcome.match : null
}

/**
 * One-shot context for enrichment/batch paths: hoists the rules and
 * entity_type fetches out of per-row work. The primary SEK account is
 * resolved lazily and memoized: most batches never contain an
 * in-/utbetalning row, so the cash_accounts query only runs when a
 * __PRIMARY_SEK__ rule actually matches.
 */
export interface SkattekontoRuleContext {
  rules: SkattekontoRuleRow[]
  entityType: EntityType
  /** The company's skattekonto account: the side every booked row takes. */
  account: SkattekontoLedgerAccount
  /** (company_settings.employer_registered ?? pays_salaries) === true.
   *  Drives the requires_employer rule gate for enskild firma. */
  employerRegistered: boolean
  resolvePrimarySek: () => Promise<string>
  /** Where the avgifter liability sits per event date, memoized: read only
   *  when the seed arbetsgivaravgift rule matches. */
  readAvgifterLiability: AvgifterLiabilityReader
  /** Which of 2518 and 2510 the company books its preliminärskatt on, per
   *  event date, memoized: read only when the seed rule for it matches. */
  readTaxEventAccount: TaxEventAccountReader
  /** The account the bokslut books the year's tax on, per event date,
   *  memoized: read only when the seed "Slutlig skatt" rule matches. */
  readYearTaxLiability: YearTaxLiabilityReader
  /** The payout a rot/rut set-off pays under kontantmetoden: read only when
   *  the seed kvittning rule matches (readRotRutSetOff). */
  readRotRutSetOff: RotRutSetOffReader
}

export async function loadRuleContext(
  supabase: SupabaseClient,
  companyId: string,
  known?: { account?: SkattekontoLedgerAccount },
): Promise<SkattekontoRuleContext> {
  if (!SAFE_ID_PATTERN.test(companyId)) {
    // Same defence-in-depth refusal as guessCounterAccount: never interpolate
    // an unvalidated id into the PostgREST .or() filter string. No rules, so
    // nothing is ever booked on the account.
    return {
      rules: [],
      entityType: 'aktiebolag',
      account: SKATTEKONTO_ACCOUNT_DEFAULT,
      employerRegistered: false,
      resolvePrimarySek: async () => resolveAccountRole(PINNED_JURISDICTION, 'bank'),
      readAvgifterLiability: Object.assign(async () => null, { prime: async () => undefined }),
      readTaxEventAccount: Object.assign(async () => ({ charge: null, credit: null }), { prime: async () => undefined }),
      readYearTaxLiability: async () => null,
      readRotRutSetOff: async () => null,
    }
  }

  const [rules, settingsResult, account] = await Promise.all([
    fetchSkattekontoRules(supabase, companyId),
    supabase
      .from('company_settings')
      .select('entity_type, employer_registered, pays_salaries')
      .eq('company_id', companyId)
      .maybeSingle(),
    known?.account ?? resolveSkattekontoAccount(supabase, companyId),
  ])
  // An unread row is not "no employer": the requires_employer rules would
  // stop matching and an avgift event would book on another counter-account.
  if (settingsResult.error) throw dbError(settingsResult.error, 'company_settings read failed')

  let primary: string | null = null
  return {
    rules,
    entityType: await resolveCompanyEntityType(supabase, companyId, settingsResult.data?.entity_type),
    account,
    // Same signal as lib/tax/deadline-config.ts: employer_registered is the
    // explicit attestation (nullable, 20260717151000; null = never attested)
    // and falls back to the onboarding pays_salaries answer. An explicit
    // false wins over pays_salaries; only a resolved true opens the gate.
    employerRegistered:
      (settingsResult.data?.employer_registered ??
        settingsResult.data?.pays_salaries) === true,
    resolvePrimarySek: async () => {
      if (primary === null) {
        primary = await resolvePrimaryBankAccount(supabase, companyId, log)
      }
      return primary
    },
    readAvgifterLiability: readAvgifterLiabilityAccount(supabase, companyId),
    readTaxEventAccount: readTaxEventAccount(supabase, companyId),
    readYearTaxLiability: readYearTaxLiabilityAccount(supabase, companyId),
    readRotRutSetOff: readRotRutSetOff(supabase, companyId),
  }
}

/**
 * The one counter-account resolver for a skattekonto event, behind every path
 * that books or suggests one: the per-row and batch booking, the list's
 * suggestion and guessCounterAccount. It walks the rules
 * (matchSkattekontoRule: legal form, amount bounds, the employer gate),
 * resolves the __PRIMARY_SEK__ sentinel against cash_accounts, lets a
 * seed-rule VAT refund clear the 1650 receivable
 * (resolveVatRefundCounterAccount), moves a seed-rule avgift event onto
 * the account the company's liability sits on
 * (resolveAvgifterLiabilityCounterAccount), moves a seed-rule preliminärskatt
 * onto the account the company books it on (resolveTaxEventCounterAccount),
 * moves a seed-rule slutlig skatt onto the account the bokslut books the
 * year's tax on (resolveFinalTaxCounterAccount), and books a seed-rule rot/rut
 * set-off under kontantmetoden as its begäran's payout
 * (resolveRotRutSetOffCounterAccount). A text no rule matches may be an
 * ended anstånd (resolveDeferralEnded). A caller only chooses how the 1650,
 * 2512 and 2852 balances are read: fresh per row when booking, what the page's
 * earlier suggestions leave when suggesting.
 */
async function resolveCounterAccount(
  // The counter side only: the skattekonto side is ctx.account at the builder.
  ctx: Omit<SkattekontoRuleContext, 'account'>,
  event: { transaktionstext: string; belopp: number | undefined; transaktionsdatum: string | undefined },
  readBalance: LedgerBalanceReader,
): Promise<RuleMatchOutcome> {
  const outcome = matchSkattekontoRule(
    ctx.rules,
    event.transaktionstext,
    ctx.entityType,
    event.belopp,
    ctx.employerRegistered,
  )
  if (outcome.kind === 'none') return resolveDeferralEnded(event, readBalance)
  if (outcome.kind !== 'match') return outcome
  const vatMatch = await resolveVatRefundCounterAccount(
    {
      ...outcome.match,
      account:
        outcome.match.account === PRIMARY_SEK_SENTINEL
          ? await ctx.resolvePrimarySek()
          : outcome.match.account,
    },
    outcome.seedRule,
    event.belopp,
    event.transaktionstext,
    event.transaktionsdatum,
    readBalance,
  )
  const avgifterMatch = await resolveAvgifterLiabilityCounterAccount(
    vatMatch,
    outcome.seedRule,
    event.transaktionsdatum,
    ctx.readAvgifterLiability,
  )
  const taxEventMatch = await resolveTaxEventCounterAccount(
    avgifterMatch,
    taxEventToFollow(outcome),
    event.transaktionstext,
    event.belopp,
    event.transaktionsdatum,
    ctx.readTaxEventAccount,
  )
  const finalTaxMatch = await resolveFinalTaxCounterAccount(
    taxEventMatch,
    outcome.seedRule,
    event.transaktionsdatum,
    ctx.readYearTaxLiability,
    readBalance,
  )
  const match = await resolveRotRutSetOffCounterAccount(finalTaxMatch, outcome.seedRule, event, ctx.readRotRutSetOff)
  // The payout cannot be split per invoice: no account is better than a guess.
  if (match === 'refuse') return { kind: 'none' }
  return { ...outcome, match }
}

/**
 * Enrich skattekonto rows with the deterministic booking suggestion the
 * per-row "Bokför" would use, so the list can show what a booking will do
 * before the user commits to it. One rules/entity_type fetch for the whole
 * page of rows.
 *
 * Only unbooked, genomförda rows get a computed suggestion; already-booked
 * rows and kommande rows get `booking_suggestion: null` without any matching
 * work (and a page of only such rows skips the fetches entirely).
 */
export async function attachBookingSuggestions<
  T extends {
    transaktionstext: string
    belopp_skatteverket: number | string
    journal_entry_id: string | null
    status: string
    transaktionsdatum?: string
  },
>(
  supabase: SupabaseClient,
  companyId: string,
  rows: T[],
  account?: SkattekontoLedgerAccount,
): Promise<
  (T & {
    booking_suggestion: SkattekontoBookingSuggestion | null
    booking_gate?: SkattekontoBookingGate | null
  })[]
> {
  const needsSuggestion = (row: T) =>
    !row.journal_entry_id && row.status !== 'upcoming'

  if (!rows.some(needsSuggestion)) {
    return rows.map(row => ({ ...row, booking_suggestion: null }))
  }

  const ctx = await loadRuleContext(supabase, companyId, { account })
  // The avgifter account and the preliminärskatt account for every event
  // date that asks for one, in one read each: the context keeps them, so the
  // rows below, which go one at a time, wait for nothing.
  const avgifterDates: Array<string | undefined> = []
  const taxEventDates = new Map<string, { event: TaxEvent; dates: Array<string | undefined> }>()
  for (const row of rows.filter(needsSuggestion)) {
    const rule = matchSkattekontoRule(
      ctx.rules,
      row.transaktionstext,
      ctx.entityType,
      Number(row.belopp_skatteverket),
      ctx.employerRegistered,
    )
    if (rule.kind === 'match' && followsAvgifterLiability(rule.match, rule.seedRule)) avgifterDates.push(row.transaktionsdatum)
    const taxEvent = taxEventToFollow(rule)
    if (taxEvent) {
      const key = `${taxEvent.accounts.join(',')}|${taxEvent.words.join(',')}`
      const group = taxEventDates.get(key) ?? { event: taxEvent, dates: [] }
      group.dates.push(row.transaktionsdatum)
      taxEventDates.set(key, group)
    }
  }
  await Promise.all([
    avgifterDates.length > 0 ? ctx.readAvgifterLiability.prime(avgifterDates) : undefined,
    ...[...taxEventDates.values()].map(({ event, dates }) => ctx.readTaxEventAccount.prime(dates, event)),
  ])
  // One read per account and event date for the whole page (1650 for a VAT
  // refund, 2512 for a slutlig skatt, 2852 for an ended anstånd). A suggestion posts nothing, so what
  // the earlier suggestions move on the account is added in row order (the
  // order the batch commits them): two refunds against one receivable, or two
  // ended anstånd against one 2852 balance, must not both be shown clearing it.
  const readBalance = readLedgerBalance(supabase, companyId, 'unknown')
  const balanceByKey = new Map<string, Promise<number | null>>()
  const suggestedMoves: Array<{ account: string; date: string | undefined; amount: number }> = []
  const readRemainingBalance: LedgerBalanceReader = async (account, eventDate, options) => {
    const key = `${account}|${eventDate ?? ''}`
    let pending = balanceByKey.get(key)
    if (!pending) {
      pending = readBalance(account, eventDate)
      balanceByKey.set(key, pending)
    }
    const balance = await pending
    if (balance === null || options?.ledgerOnly) return balance
    const alreadyMoved = suggestedMoves
      .filter((m) => m.account === account && (!eventDate || !m.date || m.date <= eventDate))
      .reduce((sum, m) => sum + m.amount, 0)
    return roundOre(balance + alreadyMoved)
  }
  const enriched: (T & {
    booking_suggestion: SkattekontoBookingSuggestion | null
    booking_gate?: SkattekontoBookingGate | null
  })[] = []

  for (const row of rows) {
    if (!needsSuggestion(row)) {
      enriched.push({ ...row, booking_suggestion: null })
      continue
    }

    const outcome = await resolveCounterAccount(
      ctx,
      {
        transaktionstext: row.transaktionstext,
        belopp: Number(row.belopp_skatteverket),
        transaktionsdatum: row.transaktionsdatum,
      },
      readRemainingBalance,
    )
    if (outcome.kind === 'employer_gated') {
      // No suggestion, but tell the UI WHY so it can show the "likely your
      // private A-skatt" hint instead of the generic "no rule matched".
      enriched.push({ ...row, booking_suggestion: null, booking_gate: 'requires_employer' })
      continue
    }
    if (outcome.kind === 'deferral_not_booked') {
      // The "no booking needed" hint with the ignore action, not "no rule matched".
      enriched.push({ ...row, booking_suggestion: null, booking_gate: 'deferral_not_booked' })
      continue
    }
    if (outcome.kind === 'none') {
      enriched.push({ ...row, booking_suggestion: null })
      continue
    }
    const match = outcome.match
    if (!match.rotRutPayout) {
      // What this booking moves on its counter account, debit minus credit:
      // the opposite of the event on the skattekonto, less the 3740 rounding
      // (a VAT refund takes the receivable off 1650, not the refund).
      suggestedMoves.push({
        account: match.account,
        date: row.transaktionsdatum,
        amount: -roundOre(Number(row.belopp_skatteverket) - (match.oreRounding ?? 0)),
      })
    }

    enriched.push({
      ...row,
      booking_suggestion: {
        account: match.account,
        account_name: getBASReference(match.account)?.account_name ?? null,
        label: match.label,
        ...(match.oreRounding ? { ore_rounding: match.oreRounding } : {}),
        ...(match.rotRutPayout
          ? {
              rot_rut_payout: {
                request_id: match.rotRutPayout.requestId,
                request_name: match.rotRutPayout.requestName,
                leg: match.rotRutPayout,
              },
            }
          : {}),
      },
    })
  }

  return enriched
}

function toLedgerTwin(c: SkattekontoMatchCandidate): SkattekontoLedgerTwin {
  return {
    journal_entry_id: c.journal_entry_id,
    voucher_series: c.voucher_series,
    voucher_number: c.voucher_number,
    entry_date: c.entry_date,
    description: c.description,
    status: c.status,
    ...(c.combined_with?.length ? { combined_with: c.combined_with } : {}),
  }
}

function toLedgerTwinMap(
  byRow: Map<string, SkattekontoMatchCandidate[]>,
): Map<string, SkattekontoLedgerTwin[]> {
  return new Map(Array.from(byRow, ([id, list]) => [id, list.map(toLedgerTwin)]))
}

/**
 * The verifikat that already carry each row's event on 1630: the candidates
 * the match flow offers (findLedgerTwinCandidates), so a refusal always
 * points at something "Koppla" can link. Every row gets an entry, empty when
 * the ledger has no twin. Throws when the search cannot be completed.
 */
export async function findSkattekontoLedgerTwins(
  supabase: SupabaseClient,
  companyId: string,
  rows: LedgerTwinProbe[],
  account?: SkattekontoLedgerAccount,
): Promise<Map<string, SkattekontoLedgerTwin[]>> {
  return toLedgerTwinMap(await findLedgerTwinCandidates(supabase, companyId, rows, account))
}

/**
 * Swedish refusal naming the twins (up to three) and the way out. A row
 * Skatteverket has not settled yet cannot be linked (linkSkattekontoRow
 * refuses it), so for `settled: false` the way out is to wait and link then.
 * A combined twin names how many other rows it links together (rows of the
 * same day or of the days around it, so the text names no day).
 */
export function ledgerTwinMessage(
  twins: SkattekontoLedgerTwin[],
  opts: { settled?: boolean; account: SkattekontoLedgerAccount },
): string {
  const ref = (t: SkattekontoLedgerTwin) =>
    t.voucher_number != null && t.voucher_number !== 0
      ? `verifikat ${formatVoucher(t)} (${t.entry_date})`
      : `ett utkast (${t.entry_date})`
  const shown = twins.slice(0, 3).map(ref)
  const rest = twins.length - shown.length
  const list =
    rest > 0
      ? `${shown.join(', ')} och ${rest} till`
      : shown.length > 1
        ? `${shown.slice(0, -1).join(', ')} och ${shown[shown.length - 1]}`
        : shown[0]
  const companions = twins.length === 1 ? twins[0].combined_with?.length ?? 0 : 0
  const target =
    twins.length > 1
      ? 'rätt verifikat'
      : companions === 1
        ? 'det tillsammans med en annan rad på skattekontot'
        : companions > 1
          ? `det tillsammans med ${companions} andra rader på skattekontot`
          : 'det'
  const wayOut =
    opts.settled === false
      ? `Skatteverket har inte genomfört händelsen ännu: vänta tills den är genomförd och koppla då raden till ${target} i stället för att bokföra händelsen en gång till. `
      : `Koppla raden till ${target} i stället för att bokföra händelsen en gång till. `
  return (
    `Händelsen finns redan i bokföringen: ${list} innehåller den redan på konto ${opts.account}. ` +
    wayOut +
    'Bokför ändå bara om händelsen verkligen har inträffat två gånger.'
  )
}

/**
 * What the ledger already holds of the open rows that have no verifikat of
 * their own, by the reconciliation's own arithmetic, so the booking guard,
 * the Avstämning page and the agent tools read one answer:
 *
 *   cover    the open rows up to a date that unlinked verifikat on 1630 hold
 *            in aggregate (a summarised year-end verifikat, crm#1043,
 *            findLedgerCoverPoint)
 *   planned  the open rows the ledger plan assigns to one open verifikat (a
 *            monthly summary from the previous system, PH 171), whatever
 *            their date: a row dated after the cover date is held all the
 *            same
 */
export interface SkattekontoLedgerHolding {
  /** The skattekonto account the holding is on (1630, or 2012 for an enskild firma that runs it there). */
  account: SkattekontoLedgerAccount
  cover: SkattekontoLedgerCover | null
  covered: Set<string>
  planned: Map<string, SkattekontoPlannedHold>
}

/**
 * The holding of a company: one bridge computation whatever the number of
 * rows; null when the company has no skattekonto. Throws when the ledger
 * cannot be read: without it no answer is safe, the same posture as the twin
 * search.
 */
export async function findSkattekontoLedgerHolding(
  supabase: SupabaseClient,
  companyId: string,
  account?: SkattekontoLedgerAccount,
): Promise<SkattekontoLedgerHolding | null> {
  let status: Awaited<ReturnType<typeof getSkattekontoReconciliationStatus>>
  try {
    status = await getSkattekontoReconciliationStatus(supabase, companyId, { account })
  } catch (err) {
    log.warn('skattekonto: what the ledger already holds could not be read', {
      companyId,
      error: err instanceof Error ? err.message : String(err),
    })
    throw new Error(
      'Kunde inte kontrollera om händelsen redan finns i bokföringen: skattekontot kunde inte läsas. Försök igen.',
    )
  }
  if (!status) return null
  return {
    account: status.account_number as SkattekontoLedgerAccount,
    cover: status.cover,
    covered: new Set(status.cover?.event_ids ?? []),
    planned: skattekontoPlannedHolds(status) ?? new Map(),
  }
}

/**
 * The one check every booking door runs: does the ledger already hold this
 * open row? The refusal to give, or null. A planned row names the one
 * verifikat and the rows it holds, which is the more exact answer, so it wins
 * over the cover when both apply.
 */
export function ledgerHoldOf(
  holding: SkattekontoLedgerHolding | null,
  rowId: string,
): SkattekontoLedgerCoverInfo | null {
  if (!holding) return null
  const planned = holding.planned.get(rowId)
  if (planned) return toPlannedHoldInfo(planned, holding.account)
  return holding.covered.has(rowId) && holding.cover ? toLedgerCoverInfo(holding.cover) : null
}

/** The same check for several rows taken together: the answer only when the ledger holds every one of them. */
export function ledgerHoldOfRows(
  holding: SkattekontoLedgerHolding | null,
  rowIds: string[],
): SkattekontoLedgerCoverInfo | null {
  const holds = rowIds.map((id) => ledgerHoldOf(holding, id))
  return holds.length > 0 && holds.every((h) => h !== null) ? holds[0] : null
}

/**
 * A planned row as the refusal carries it: the rows of the link and the one
 * verifikat, or every verifikat of the amount they could belong to, in date
 * order.
 */
function toPlannedHoldInfo(hold: SkattekontoPlannedHold, account: SkattekontoLedgerAccount): SkattekontoLedgerCoverInfo {
  const entries = [...(hold.rivals ?? []), hold.entry].sort((a, b) => (a.entry_date < b.entry_date ? -1 : a.entry_date > b.entry_date ? 1 : 0))
  return {
    account_number: account,
    through_date: hold.to_date,
    kind: 'planned_link',
    event_count: hold.event_ids.length,
    event_total: hold.total,
    event_ids: hold.event_ids,
    entries: toCoverInfoEntries(entries),
    entry_count: entries.length,
  }
}

/** The verifikat a refusal lists, with the fields the dialogs show. */
function toCoverInfoEntries(entries: SkattekontoPlannedHold['entry'][]): SkattekontoLedgerCoverInfo['entries'] {
  return entries.map((e) => ({
    journal_entry_id: e.journal_entry_id,
    voucher_series: e.voucher_series,
    voucher_number: e.voucher_number,
    entry_date: e.entry_date,
    description: e.description,
    status: e.status,
    open_amount: e.open_amount,
  }))
}

/** The cover as a refusal carries it: the totals and the largest verifikat. */
export function toLedgerCoverInfo(cover: SkattekontoLedgerCover): SkattekontoLedgerCoverInfo {
  return {
    account_number: cover.account_number,
    through_date: cover.through_date,
    kind: cover.kind,
    event_count: cover.event_count,
    event_total: cover.event_total,
    entries: toCoverInfoEntries(cover.entries.slice(0, 5)),
    entry_count: cover.entries.length,
  }
}

/**
 * Swedish refusal for a row a summarised verifikat already covers: what the
 * arithmetic shows, which verifikat, and the way out (link, with a remainder
 * when the sums differ). Booking stays possible on an explicit override.
 */
export function ledgerCoverMessage(cover: SkattekontoLedgerCoverInfo): string {
  const ref = (t: SkattekontoLedgerCoverInfo['entries'][number]) =>
    t.voucher_number != null && t.voucher_number !== 0
      ? `${formatVoucher(t)} (${t.entry_date})`
      : `utan nummer (${t.entry_date})`
  const shown = cover.entries.slice(0, 3).map(ref)
  const rest = cover.entry_count - shown.length
  const list = rest > 0 ? `${shown.join(', ')} och ${rest} till` : shown.join(', ')
  const rows =
    cover.event_count === 1 ? 'den obokförda händelsen' : `de ${cover.event_count} obokförda händelserna`
  const total = formatCurrency(cover.event_total, 'SEK', { minimumFractionDigits: 2 })
  if (cover.kind === 'planned_link') {
    const others = cover.event_count - 1
    const held =
      others === 0
        ? 'den här händelsen'
        : others === 1
          ? 'den här händelsen och en annan obokförd händelse'
          : `den här händelsen och ${others} andra obokförda händelser`
    if (cover.entry_count > 1) {
      return (
        `Händelsen ser redan ut att vara bokförd: ${cover.entry_count} verifikat på konto ${cover.account_number} (${list}) är inte kopplade till någon händelse och motsvarar vart och ett på öret ${held} (${total}). ` +
        'Välj vilket verifikat som hör till händelsen och koppla dem i stället för att bokföra händelsen en gång till (Avstämning, Skattekonto, Matcha manuellt). ' +
        'Bokför ändå bara om händelsen verkligen saknas i bokföringen.'
      )
    }
    return (
      `Händelsen finns redan i bokföringen: verifikat ${list} på konto ${cover.account_number} är inte kopplat till någon händelse och motsvarar på öret ${held} (${total}). ` +
      'Koppla händelserna till verifikatet i stället för att bokföra dem en gång till (Avstämning, Skattekonto, Koppla föreslagna). ' +
      'Bokför ändå bara om händelsen verkligen saknas i bokföringen.'
    )
  }
  const proof =
    cover.kind === 'events_equal'
      ? `Verifikat på konto ${cover.account_number} som inte är kopplade till någon händelse (${list}) motsvarar exakt ${rows} t.o.m. ${cover.through_date} (${total}).`
      : `Konto ${cover.account_number} stämmer redan med Skatteverket per ${cover.through_date} fast ${rows} t.o.m. det datumet (${total}) saknar egna verifikat: de ingår i verifikat som inte är kopplade till någon händelse (${list}).`
  return (
    `Händelsen ser redan ut att vara bokförd. ${proof} ` +
    'Koppla händelserna till verifikatet i stället för att bokföra dem en gång till (Avstämning, Skattekonto, Matcha manuellt). ' +
    'Det verifikatet innehåller utöver händelserna står kvar som återstående belopp. ' +
    'Bokför ändå bara om händelsen verkligen saknas i bokföringen.'
  )
}

/** "verifikat A14 (2026-02-28)", up to three, "och N till" for the rest. */
function verifikatList(entries: SkattekontoLedgerTwin[]): string {
  const ref = (t: SkattekontoLedgerTwin) =>
    t.voucher_number != null && t.voucher_number !== 0
      ? `verifikat ${formatVoucher(t)} (${t.entry_date})`
      : `ett utkast (${t.entry_date})`
  const shown = entries.slice(0, 3).map(ref)
  const rest = entries.length - shown.length
  if (rest > 0) return `${shown.join(', ')} och ${rest} till`
  return shown.length > 1 ? `${shown.slice(0, -1).join(', ')} och ${shown[shown.length - 1]}` : shown[0]
}

/**
 * Swedish refusal for a row whose event the ledger already holds without the
 * skattekonto (skattekonto-direct.ts): which verifikat, what it books, and
 * the ways out. Linking is no way out here: the verifikat has no line on
 * the skattekonto account to link (matchSkattekontoToEntry refuses it).
 */
export function ledgerDirectMessage(
  holders: SkattekontoLedgerTwin[],
  counter: SkattekontoCounterLine,
  account: SkattekontoLedgerAccount,
): string {
  const amount = formatCurrency(Math.abs(counter.net), 'SEK', { minimumFractionDigits: 2 })
  const what = isCashAccount(counter.account)
    ? `betalningen, ${amount},`
    : `${amount} på konto ${counter.account} direkt mot banken,`
  return (
    `Händelsen finns redan i bokföringen utan skattekontot: ${verifikatList(holders)} bokför redan ${what} utan någon rad på konto ${account}. ` +
    'Bokförs raden kommer händelsen med två gånger. ' +
    `Låt raden vara obokförd (ignorera den), eller rätta verifikatet så att betalningen går via konto ${account} och koppla sedan raden till det. ` +
    'Bokför ändå bara om händelsen verkligen saknas i bokföringen.'
  )
}

/** The longest reason an override keeps: what the verifikat notes carry. */
export const DUPLICATE_REASON_MAX_LENGTH = 500

/** The override's reason, trimmed and capped; null when none was given (no override). */
export function normaliseDuplicateReason(reason: unknown): string | null {
  if (typeof reason !== 'string') return null
  const trimmed = reason.trim().replace(/\s+/g, ' ')
  return trimmed ? trimmed.slice(0, DUPLICATE_REASON_MAX_LENGTH) : null
}

/**
 * The verifikat note of a booking over the guard: what the ledger already
 * held the event in, and the reason given. Plain Swedish, part of the
 * verifikation, so an auditor reads the decision where the entry is.
 */
export function duplicateOverrideNote(
  reason: string,
  twins: SkattekontoLedgerTwin[],
  held: SkattekontoLedgerCoverInfo | null,
  account: SkattekontoLedgerAccount,
  direct: SkattekontoLedgerTwin[] = [],
): string {
  const ref = (t: SkattekontoLedgerTwin) =>
    t.voucher_number != null && t.voucher_number !== 0 ? formatVoucher(t) : `utkast ${t.entry_date}`
  const refs = (twins.length > 0 ? twins : held ? held.entries : direct).slice(0, 5).map(ref).join(', ')
  return `Bokförd trots att bokföringen redan innehåller händelsen (${refs || `verifikat på konto ${account}`}). Skäl: ${reason}`
}

/**
 * Partial unique index journal_entries_system_source_live_unique (migration
 * 20260920145033, widened to 'tax_account' by 20261109170200): one live
 * (draft or posted) entry per (company_id, source_id) across source_type
 * 'system' and 'tax_account', so a row booked as 'system' before the move
 * cannot get a second verifikat as 'tax_account'. The booking below writes
 * source_id = the skattekonto row id, so a second Bokför racing the first for
 * the same row fails at the draft INSERT with 23505 before any draft exists.
 * The engine wraps the failure in BookkeepingDatabaseError and keeps only the
 * Postgres message, which names the index: match on that.
 */
const SYSTEM_SOURCE_LIVE_UNIQUE_INDEX = 'journal_entries_system_source_live_unique'

function isSystemSourceLiveUniqueError(err: unknown): boolean {
  return err instanceof Error && err.message.includes(SYSTEM_SOURCE_LIVE_UNIQUE_INDEX)
}

/** The refusal of a row behind the company lock date, met at its draft or before its year is opened; null for any other error. */
function lockDateRefusal(err: unknown, date: string): SkattekontoBookingError | null {
  if (!isLockDateRefusal(err)) return null
  return new SkattekontoBookingError(
    `Bokföringens låsdatum täcker ${date}. ` +
      'Flytta låsdatumet under Inställningar → Bokföring eller hoppa över raden.',
    'PERIOD_LOCKED',
  )
}

/** The skattekonto row fields the verifikat is built from. */
export interface SkattekontoEntrySource {
  id: string
  transaktionsdatum: string
  transaktionstext: string
  belopp_skatteverket: number | string
  transaktionsidentitet?: string | null
}

/**
 * The verifikat one skattekonto row books, everything but its fiscal period:
 * the builder bokforSkattekontoTransaction posts with and the MCP staging
 * preview shows (toEntryPreview), so the approver reads the executor's own
 * lines, not a description of them. Sign convention at the top of the file.
 * A rot/rut set-off with guess.rotRutPayout books the payout's lines
 * (buildRotRutPayoutLines) in place of the one counter line.
 */
export function buildSkattekontoEntry(
  tx: SkattekontoEntrySource,
  guess: CounterAccountMatch,
  account: SkattekontoLedgerAccount,
  voucherSeries?: string,
): Omit<CreateJournalEntryInput, 'fiscal_period_id'> {
  const amount = Math.abs(Number(tx.belopp_skatteverket))
  const isCreditToSkattekonto = Number(tx.belopp_skatteverket) > 0
  // A VAT refund that clears 1650 within 1 kr: the counter line takes the
  // receivable and the gap is a third line on 3740 (credit when the refund is
  // larger, debit when smaller). Only ever set on a credit to the skattekonto.
  const oreRounding = isCreditToSkattekonto ? (guess.oreRounding ?? 0) : 0
  const roundingLines: CreateJournalEntryLineInput[] =
    oreRounding === 0
      ? []
      : [
          {
            account_number: VAT_ROUNDING_ACCOUNT,
            debit_amount: oreRounding < 0 ? roundOre(-oreRounding) : 0,
            credit_amount: oreRounding > 0 ? roundOre(oreRounding) : 0,
            line_description: 'Öres- och kronutjämning',
          },
        ]

  // A rot/rut set-off under kontantmetoden is its begäran's payout: the
  // payout's own lines, with the skattekonto as the money in.
  const payout =
    isCreditToSkattekonto && guess.rotRutPayout
      ? buildRotRutPayoutLines({ bankAccount: account, legs: [guess.rotRutPayout] })
      : null
  if (payout && payout.total !== roundOre(amount)) {
    throw new Error(`Rot/rut-utbetalningen ${payout.total} stämmer inte med skattekontohändelsen ${amount}`)
  }

  const lines: CreateJournalEntryLineInput[] = payout
    ? [{ ...payout.lines[0], line_description: tx.transaktionstext }, ...payout.lines.slice(1)]
    : isCreditToSkattekonto
    ? [
        {
          account_number: account,
          debit_amount: amount,
          credit_amount: 0,
          line_description: tx.transaktionstext,
        },
        {
          account_number: guess.account,
          debit_amount: 0,
          credit_amount: roundOre(amount - oreRounding),
          line_description: guess.label,
        },
        ...roundingLines,
      ]
    : [
        {
          account_number: guess.account,
          debit_amount: amount,
          credit_amount: 0,
          line_description: guess.label,
        },
        {
          account_number: account,
          debit_amount: 0,
          credit_amount: amount,
          line_description: tx.transaktionstext,
        },
      ]

  return {
    entry_date: tx.transaktionsdatum,
    description: `Skattekonto: ${tx.transaktionstext}`,
    source_type: 'tax_account',
    source_id: tx.id,
    notes: `Genererad från skattekonto-synk. Skatteverket-id: ${tx.transaktionsidentitet ?? '-'}`,
    ...(voucherSeries ? { voucher_series: voucherSeries } : {}),
    lines,
  }
}

/**
 * The business event of a booked skattekonto row (kind
 * se.tax_account.booked), for the posting port: recorded while
 * POSTING_EVENTS is shadow or strict, never built while it is off. Pure.
 * Dated the row's transaktionsdatum, the amount Skatteverket's belopp as a
 * magnitude, the direction in for a credit on the skattekonto (a payment, a
 * refund, intäktsränta) and out for a debit (a charge). Filed under the
 * skattekonto; the counter account came from skattekonto_rules. The row has
 * no typed handle and Skatteverket is no party (the closed party types name
 * the company's own counterparties): the verifikat's source_id names the
 * row.
 */
export function skattekontoBusinessEvent(
  tx: Pick<SkattekontoEntrySource, 'transaktionsdatum' | 'belopp_skatteverket'>,
  linkBasis: LinkBasisColumns,
  /** The utgående moms a rot/rut set-off books as its begäran's payout (CounterAccountMatch.rotRutPayout). */
  recognisedVatSek = 0,
): BusinessEventDraft {
  const belopp = Number(tx.belopp_skatteverket)
  const vat = Math.abs(recognisedVatSek)
  return {
    ...(vat > 0 ? { taxAmounts: [{ tax: 'vat' as const, treatment: null, amount_sek: vat }] } : {}),
    kind: 'se.tax_account.booked',
    category: 'se.tax.settlement',
    occurredOn: tx.transaktionsdatum,
    // Skatteverket keeps the skattekonto in kronor.
    currency: 'SEK',
    amount: Math.abs(belopp),
    amountSek: Math.abs(belopp),
    evidence: {
      ...(belopp !== 0 ? { direction: belopp > 0 ? 'in' : 'out' } : {}),
      link_basis: linkBasis.link_basis,
      link_evidence: linkBasis.link_evidence ?? undefined,
    },
    pendingOperationId: linkBasis.link_evidence?.pending_operation_id ?? null,
    mappingVersion: mappingVersion('taxAccountRules'),
    jurisdiction: 'SE',
  }
}

/**
 * The counter line of a built skattekonto verifikat: the line that is not on
 * the skattekonto account and not the 3740 öresavrundning, in ledger sign.
 * What the direct-booking check (skattekonto-direct.ts) looks for.
 */
export function counterLineOf(
  entry: Pick<CreateJournalEntryInput, 'lines'>,
  account: SkattekontoLedgerAccount,
): SkattekontoCounterLine | null {
  const line = entry.lines.find(
    (l) => l.account_number !== account && l.account_number !== VAT_ROUNDING_ACCOUNT,
  )
  if (!line) return null
  return {
    account: line.account_number,
    net: roundOre(Number(line.debit_amount || 0) - Number(line.credit_amount || 0)),
  }
}

/**
 * Create a draft journal entry for one skattekonto_transactions row.
 *
 * Throws SkattekontoBookingError on:
 *   - already-booked rows (journal_entry_id present, or a live verifikat for
 *     the row already exists: journal_entries_system_source_live_unique)
 *   - a ledger twin: another live verifikat already carries the event on
 *     1630 (LEDGER_TWIN_EXISTS), unless overridden with a reason
 *   - a ledger hold: unlinked verifikat on 1630 already hold the event, in
 *     aggregate or by the ledger plan (LEDGER_COVER_EXISTS, ledgerHoldOf),
 *     unless overridden with a reason
 *   - a direct booking: a bank verifikat without any 1630 line already books
 *     the counter line in the event's month (LEDGER_DIRECT_EXISTS,
 *     skattekonto-direct.ts), unless overridden with a reason
 *   - missing/locked fiscal period for the transaktionsdatum
 *   - no rule match → user must categorize manually
 *
 * Returns the created JournalEntry. Caller is responsible for writing
 * `journal_entry_id` back onto the skattekonto_transactions row.
 */
export async function bokforSkattekontoTransaction(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  transactionId: string,
  // Batch callers pass a preloaded context so rules/entity_type are fetched
  // once per batch instead of once per row. Omitted → per-call fetches,
  // identical to the original single-row behaviour.
  ruleContext?: SkattekontoRuleContext,
  options?: {
    // requireSettled: reject rows that Skatteverket has not settled yet
    // (status !== 'booked'). The batch commit path sets this: a kommande row
    // must never land in an immutable posted verifikat. The single-row draft
    // endpoint keeps its historical behaviour (draft for user review).
    requireSettled?: boolean
    // Explicit series for this verifikat; omitted resolves tax_account in company settings.
    voucherSeries?: string
    // duplicateReason: the override. Book even though the ledger already
    // holds the event (a twin, or a hold), because of this stated reason,
    // which the verifikat carries in its notes. Only an explicit per-row
    // decision by the user or agent sets it (the event really happened twice,
    // or really is missing from the books); no caller defaults it, and an
    // empty reason is no override.
    duplicateReason?: string
    // ledgerTwins: this row's twins, precomputed by a batch caller in one
    // search for all rows. Omitted → searched here for this row alone.
    ledgerTwins?: SkattekontoLedgerTwin[]
    // ledgerHolding: the company's holding (null = no skattekonto), computed
    // once by a batch caller. Omitted → computed here.
    ledgerHolding?: SkattekontoLedgerHolding | null
    // ledgerDirect: this row's direct holders, precomputed by a batch caller
    // for the counter line it resolved then. Used only while the counter
    // line is still the same (a refund booked earlier in the batch can move
    // the next one from 1650 to 2650); otherwise searched here.
    ledgerDirect?: { counter: SkattekontoCounterLine; holders: SkattekontoLedgerTwin[] }
  },
): Promise<JournalEntry> {
  // A company that keeps its skattekonto outside the books books nothing
  // from it (lib/company/skattekonto-in-books.ts). A batch caller has
  // asked once for every row.
  if (!ruleContext) await assertSkattekontoInBooks(supabase, companyId)

  // 1. Load the transaction
  const { data: tx, error: txError } = await supabase
    .from('skattekonto_transactions')
    .select('*')
    .eq('id', transactionId)
    .eq('company_id', companyId)
    .maybeSingle()

  // A failed read is not a missing row; an id that is no uuid (22P02) is.
  if (txError && txError.code !== '22P02') throw dbError(txError, 'skattekonto_transactions read failed')
  if (!tx) {
    throw new SkattekontoBookingError(
      'Skattekonto-transaktionen hittades inte.',
      'TRANSACTION_NOT_FOUND',
    )
  }

  if (tx.journal_entry_id) {
    throw new SkattekontoBookingError(
      'Transaktionen är redan bokförd.',
      'ALREADY_BOOKED',
    )
  }

  // An ignored row is triaged-and-excluded by an explicit user decision:
  // booking it silently would contradict that decision. The gate sits before
  // any draft is created so no orphan draft is left behind. Unignore (fully
  // reversible) is the way back onto the work list.
  if (tx.is_ignored) {
    throw new SkattekontoBookingError(
      'Transaktionen är ignorerad. Återställ den innan du bokför.',
      'ROW_IGNORED',
    )
  }

  // A Kronofogden-only row is no Skatteverket event: nothing moves on the
  // skattekonto account, whatever path asks (skattekonto-open-rows.ts).
  if (isKronofogdenOnlyRow(tx)) {
    throw new SkattekontoBookingError(KRONOFOGDEN_ROW_REFUSAL, 'NOT_SETTLED')
  }

  if (options?.requireSettled && tx.status !== 'booked') {
    throw new SkattekontoBookingError(
      'Händelsen är inte genomförd hos Skatteverket ännu och kan inte bokföras.',
      'NOT_SETTLED',
    )
  }

  // The ledger may already hold this event: a verifikat imported by SIE from
  // the previous system, a manual voucher, a bank-feed transfer. The feed's
  // dedup key only knows skattekonto rows, so without this check the same
  // event lands on 1630 twice. The test is the match flow's own candidate
  // search (exact öre and side, inside the window, not already linked, not a
  // storno pair), so the refusal names exactly what "Koppla" can link. It
  // runs before the rule match on purpose: for a twin the answer is Koppla,
  // never "create it manually", which would duplicate it by hand. A row
  // Skatteverket has not settled yet (the single-row draft path opens
  // kommande rows) cannot be linked either, so its refusal says to wait and
  // link once it is settled.
  //
  // The skattekonto account (1630, or 2012 for an enskild firma that runs it
  // there) is resolved once: the twin search, the holding, the rule context
  // and the verifikat all use the same account.
  const account = ruleContext?.account ?? (await resolveSkattekontoAccount(supabase, companyId))
  const reason = normaliseDuplicateReason(options?.duplicateReason)
  const twins =
    options?.ledgerTwins ??
    (await findSkattekontoLedgerTwins(supabase, companyId, [tx], account)).get(tx.id) ??
    []
  if (twins.length > 0 && !reason) {
    throw new SkattekontoBookingError(
      ledgerTwinMessage(twins, { settled: tx.status === 'booked', account }),
      'LEDGER_TWIN_EXISTS',
      twins,
    )
  }

  // No verifikat carries exactly this event, yet the ledger may hold it
  // inside a summarised one: a year-end verifikat that books every event of
  // the year on 1630, some of them from before the fetched history
  // (crm#1043), or a monthly summary the ledger plan assigns the row to
  // (PH 171), whatever the row's date. No amount search finds that. The
  // reconciliation's arithmetic does (ledgerHoldOf, the one check every
  // booking door runs). The answer is to link it there; the same override
  // books it anyway. Only a settled row is ever held (a kommande row is in
  // no saldo yet).
  const held =
    twins.length === 0 && tx.status === 'booked'
      ? ledgerHoldOf(
          options?.ledgerHolding !== undefined
            ? options.ledgerHolding
            : await findSkattekontoLedgerHolding(supabase, companyId, account),
          tx.id,
        )
      : null
  if (held && !reason) {
    throw new SkattekontoBookingError(ledgerCoverMessage(held), 'LEDGER_COVER_EXISTS', undefined, held)
  }

  // 2+3. Resolve counter-account via skattekonto_rules (entity_type decides
  // AB/EF-specific accounts; requires_employer gates payroll rules for a
  // non-employer enskild firma). The per-call path builds the same context
  // the batch path preloads, so both share one matcher and one gate.
  const ctx = ruleContext ?? (await loadRuleContext(supabase, companyId, { account }))
  // The 1650 balance is read fresh for every row (no memo): a batch commits
  // row by row, so a refund booked earlier in the batch is already counted.
  const outcome = await resolveCounterAccount(
    ctx,
    {
      transaktionstext: tx.transaktionstext,
      belopp: Number(tx.belopp_skatteverket),
      transaktionsdatum: tx.transaktionsdatum,
    },
    readLedgerBalance(supabase, companyId, 'stop'),
  )
  if (outcome.kind === 'employer_gated') {
    throw new SkattekontoBookingError(
      `"${tx.transaktionstext}" på en enskild firmas skattekonto är oftast skatt som en ` +
        'arbetsgivare dragit från din privata lön och ingen affärshändelse i firman: ' +
        'bokför manuellt om den ändå gäller firmans anställda, annars kan raden ignoreras.',
      'NO_COUNTER_ACCOUNT',
    )
  }
  if (outcome.kind === 'deferral_not_booked') {
    throw new SkattekontoBookingError(deferralNotBookedMessage(tx.transaktionstext), 'NO_COUNTER_ACCOUNT')
  }
  const guess: CounterAccountMatch | null = outcome.kind === 'match' ? outcome.match : null
  if (!guess) {
    throw new SkattekontoBookingError(
      `Vi kunde inte gissa motkontot för "${tx.transaktionstext}". Skapa verifikatet manuellt.`,
      'NO_COUNTER_ACCOUNT',
    )
  }

  // The verifikat, from the builder the staging preview shows too.
  const built = buildSkattekontoEntry(tx, guess, ctx.account, options?.voucherSeries)

  // Nothing on the skattekonto account holds the event, yet the ledger may
  // hold it without that account: a previous system that paid the tax
  // straight from the bank to the tax accounts, or a bank line booked here
  // as 1930 against 2510 (PH 171). Every guard above reads the skattekonto
  // account and finds nothing. The check is the counter line itself: a bank
  // verifikat in the event's month that already books exactly it
  // (skattekonto-direct.ts). It needs the counter account, so it runs after
  // the rule match. Linking is no way out (no skattekonto line to link):
  // the answer is to leave the row unbooked, or to correct the verifikat;
  // the same override books it anyway.
  // A set-off booked as its begäran's payout has no single counter line; the
  // open begäran it matched is its duplicate guard (a payout booked anywhere
  // else settled it).
  const counter = guess.rotRutPayout ? null : counterLineOf(built, ctx.account)
  const direct =
    twins.length === 0 && !held && counter
      ? options?.ledgerDirect && sameCounterLine(options.ledgerDirect.counter, counter)
        ? options.ledgerDirect.holders
        : ((
            await findDirectLedgerHolders(
              supabase,
              companyId,
              [{ id: tx.id, transaktionsdatum: tx.transaktionsdatum, counter }],
              ctx.account,
            )
          ).get(tx.id) ?? [])
      : []
  if (direct.length > 0 && counter && !reason) {
    throw new SkattekontoBookingError(
      ledgerDirectMessage(direct, counter, ctx.account),
      'LEDGER_DIRECT_EXISTS',
      undefined,
      undefined,
      direct,
    )
  }
  // Booked over a twin, a hold or a direct booking: the verifikat itself
  // says so, what it overrode and why, so the decision stays with the record
  // (BFNAR 2013:2 p. 9.16) whichever door booked it.
  const overrideNote =
    reason && (twins.length > 0 || held || direct.length > 0)
      ? duplicateOverrideNote(reason, twins, held, account, direct)
      : null

  // 4. Resolve fiscal period for entry date
  const fiscalPeriodId = await fiscalPeriodForBooking(
    supabase,
    companyId,
    tx.transaktionsdatum,
  ).catch((err: unknown) => {
    throw lockDateRefusal(err, tx.transaktionsdatum) ?? err
  })
  if (!fiscalPeriodId) {
    // Distinguish "predates the company's bookkeeping entirely" from an
    // ordinary locked/missing period: for an enskild firma the personal
    // skattekonto history predates the company, and telling the user to
    // "unlock the period" for a date no period will ever cover is a dead
    // end. The ignore action is the way out for those rows.
    const earliestPeriodStart = await getEarliestFiscalPeriodStart(
      supabase,
      companyId,
    )
    if (earliestPeriodStart && tx.transaktionsdatum < earliestPeriodStart) {
      throw new SkattekontoBookingError(
        `Datumet ${tx.transaktionsdatum} ligger före företagets första räkenskapsår ` +
          `(som börjar ${earliestPeriodStart}). Händelsen gäller sannolikt tiden före ` +
          'bokföringens start och kan ignoreras.',
        'PERIOD_LOCKED',
      )
    }
    throw new SkattekontoBookingError(
      `Datumet ${tx.transaktionsdatum} ligger i en låst eller saknad räkenskapsperiod. ` +
        `Lås upp perioden eller hoppa över raden. Saknas räkenskapsåret? ${CREATE_FISCAL_YEAR_SV}. ${EXTEND_FIRST_FISCAL_YEAR_SV}`,
      'PERIOD_LOCKED',
    )
  }

  // 5. The verifikat built above, in its fiscal period.
  const input: CreateJournalEntryInput = {
    ...built,
    ...(overrideNote ? { notes: `${built.notes} ${overrideNote}` } : {}),
    fiscal_period_id: fiscalPeriodId,
  }

  // The database is the arbiter of "one live verifikat per skattekonto row";
  // the precheck above is only the friendly fast path. A concurrent Bokför
  // that lost the race fails right here with nothing left behind, and gets
  // the same Swedish message the precheck gives.
  let entry: JournalEntry
  try {
    // Posting port (step 2): the engine gets the input unchanged; while
    // POSTING_EVENTS is shadow or strict the se.tax_account.booked event is
    // recorded first and linked to the draft, before the claim below and
    // before a voucher number is drawn (a batch commits it, the single-row
    // door leaves it for review).
    entry = await postingPort.draftJournalEntry({
      supabase,
      companyId,
      userId,
      // Built only while the port is on: off, the call is the one it was.
      event: () =>
        skattekontoBusinessEvent(
          tx,
          linkBasisColumns('user_created'),
          installmentOutputVat(guess.rotRutPayout?.recognition?.lines ?? []),
        ),
      input,
    })
  } catch (err) {
    if (isSystemSourceLiveUniqueError(err)) {
      throw new SkattekontoBookingError(
        'Transaktionen är redan bokförd.',
        'ALREADY_BOOKED',
      )
    }
    // Step 4's findFiscalPeriod skips only a closed year: a period locked but
    // not closed, or a date the company lock date covers, passes it, and the
    // engine's lock trigger refuses the draft instead. The same PERIOD_LOCKED
    // the precheck answers, so every door says the lock, not a server error.
    const behindLockDate = lockDateRefusal(err, tx.transaktionsdatum)
    if (behindLockDate) throw behindLockDate
    if (isPeriodLockRefusal(err)) {
      throw new SkattekontoBookingError(
        `Datumet ${tx.transaktionsdatum} ligger i en låst räkenskapsperiod. ` +
          'Lås upp perioden eller hoppa över raden.',
        'PERIOD_LOCKED',
      )
    }
    throw err
  }

  // Link the row back so the dashboard can show "Bokförd" status. The
  // backlink is a conditional CLAIM, not a blind write: `.is('journal_entry_id',
  // null)` lets exactly one writer win the row. A concurrent Bokför can no
  // longer reach this point (the unique index above stops it), so zero
  // affected rows now means a concurrent Koppla (match to an existing
  // verifikat) took the row between our precheck and now: surface
  // ALREADY_BOOKED instead of double-posting.
  //
  // A draft the row does not keep is cancelled through the engine's
  // compensation door (cancelOrphanedEntry): left live, it holds the row's
  // one-live-verifikat index (journal_entries_system_source_live_unique
  // counts drafts), so every retry was refused as booked. The row is claimed
  // before a rot/rut set-off settles its begäran (below), so a failed claim
  // has settled nothing and its draft is cancelled like any other.
  const { data: claimed, error: claimError } = await supabase
    .from('skattekonto_transactions')
    .update({ journal_entry_id: entry.id, ...linkBasisColumns('user_created') })
    .eq('id', tx.id)
    .eq('company_id', companyId)
    .is('journal_entry_id', null)
    .select('id')

  // Give the row back and cancel the draft. An error does not prove the
  // claim did not apply (its answer can be lost), so the unlink is held to
  // this draft and runs before the cancel: a row still pointing at the draft
  // keeps it, instead of resting on a cancelled verifikat.
  const releaseRowAndDraft = async () => {
    const unlink = async () =>
      (await supabase
        .from('skattekonto_transactions')
        .update({ journal_entry_id: null })
        .eq('id', tx.id)
        .eq('company_id', companyId)
        .eq('journal_entry_id', entry.id)).error
    const unlinkError = (await unlink()) && (await unlink())
    if (unlinkError) {
      log.error('skattekonto unlink failed; the draft is kept', unlinkError, { transactionId: tx.id, entryId: entry.id })
      return
    }
    await cancelOrphanedEntry(supabase, companyId, userId, entry.id)
  }

  if (claimError) {
    // A failed write is no booking by someone else: the row can be booked again.
    log.error('skattekonto claim failed', claimError, { companyId, transactionId: tx.id, entryId: entry.id })
    await releaseRowAndDraft()
    throw new SkattekontoBookingError(
      'Transaktionen kunde inte kopplas till verifikatet, så inget bokfördes. Försök igen.',
      'CLAIM_FAILED',
    )
  }
  if (!claimed || claimed.length === 0) {
    await cancelOrphanedEntry(supabase, companyId, userId, entry.id)
    throw new SkattekontoBookingError(
      'Transaktionen är redan bokförd.',
      'ALREADY_BOOKED',
    )
  }

  // A set-off booked as its begäran's payout settles the begäran with the
  // settle flow's own writes, once the row is claimed: a begäran settled
  // meanwhile (a bank row matched to it) refuses the row instead of booking
  // the payout twice. Settled last, so a failure before it leaves the
  // begäran as it was. A begäran is never left settled by a cancelled draft:
  // a reversal releases it (release_rot_rut_settlement_on_reversal), a
  // cancel does not.
  if (guess.rotRutPayout) {
    const attached = await attachRotRutPayoutVoucher(supabase, companyId, {
      requestId: guess.rotRutPayout.requestId,
      journalEntryId: entry.id,
      amount: guess.rotRutPayout.amount,
    })
    if (!attached.ok) {
      if (attached.kind === 'error') {
        log.error('rot/rut begäran could not be settled by the skattekonto set-off', attached.error, {
          companyId,
          transactionId: tx.id,
          entryId: entry.id,
        })
        // The settle write failed, and its answer may have been lost after it
        // applied: the begäran is put back first. If that fails too, the row
        // keeps its draft, which may be what settles the begäran.
        const released = attached.previous
          ? await releaseRotRutPayoutVoucher(supabase, companyId, {
              previous: attached.previous,
              journalEntryId: entry.id,
            })
          : { error: null }
        if (released.error) {
          log.error('rot/rut begäran could not be put back; the row keeps its draft', released.error, {
            companyId,
            transactionId: tx.id,
            entryId: entry.id,
          })
        } else {
          await releaseRowAndDraft()
        }
        throw new Error(`Rot/rut-begäran ${guess.rotRutPayout.requestName} kunde inte markeras som utbetald.`)
      }
      await releaseRowAndDraft()
      if (attached.code === 'ROT_RUT_REQUEST_NOT_FOUND') {
        throw new SkattekontoBookingError(
          `Rot/rut-begäran ${guess.rotRutPayout.requestName} som händelsen matchade finns inte längre. ` +
            'Bokför raden på annat sätt.',
          'ROT_RUT_REQUEST_NOT_FOUND',
        )
      }
      if (attached.code === 'ROT_RUT_REQUEST_CANCELLED_OR_REJECTED') {
        throw new SkattekontoBookingError(
          `Rot/rut-begäran ${guess.rotRutPayout.requestName} som händelsen matchade är makulerad eller avslagen. ` +
            'Bokför raden på annat sätt.',
          'ROT_RUT_REQUEST_CANCELLED_OR_REJECTED',
        )
      }
      throw new SkattekontoBookingError(
        `Rot/rut-begäran ${guess.rotRutPayout.requestName} har redan bokförts som utbetald. ` +
          'Ladda om och försök igen.',
        'ALREADY_BOOKED',
      )
    }
  }

  return entry
}

export type { SkattekontoBatchResult }

/** Errors a batch threw before its first row: nothing was booked. */
const thrownBeforeAnyRow = new WeakSet<object>()

/**
 * True when bokforSkattekontoTransactionsBatch threw this error from its
 * reads before the first row, so no row was booked and the batch can be run
 * again as it is. A row's own failure never throws: it is in the results.
 */
export function failedBeforeAnyBooking(err: unknown): boolean {
  return typeof err === 'object' && err !== null && thrownBeforeAnyRow.has(err)
}

/**
 * The batch's reads before its first row: the rules, the ledger twins, the
 * holding and the direct bookings of every row. Nothing is written here.
 */
async function readBatchContext(supabase: SupabaseClient, companyId: string, ids: string[]) {
  // Outside the books: the whole batch is refused, not row by row.
  await assertSkattekontoInBooks(supabase, companyId)
  const ruleContext = await loadRuleContext(supabase, companyId)
  // One candidate search for every open row. A row missing from the map
  // (booked, ignored or gone at read time) searches for itself if it is
  // still bookable when its turn comes. Overridden rows are searched too:
  // their verifikat names what they were booked over. Both read the
  // company's skattekonto account (PH 175).
  const twinsByRow = toLedgerTwinMap(
    await findLedgerTwinCandidatesForIds(supabase, companyId, ids, ruleContext.account),
  )
  const ledgerHolding =
    ids.length > 0 ? await findSkattekontoLedgerHolding(supabase, companyId, ruleContext.account) : null
  // The direct-booking check (skattekonto-direct.ts) for the rows neither a
  // twin nor the holding answers, in one search: each row's counter line is
  // resolved the way its booking resolves it. A row whose line has changed
  // by its turn (a refund before it cleared 1650) searches for itself. The
  // probe reads balances as a suggestion does ('unknown'): one unread 1650
  // must not fail every row of the batch, and that row's own booking reads
  // again and stops on its own (SKATTEKONTO_LEDGER_READ_FAILED).
  const directByRow = await findDirectLedgerHoldersForIds(
    supabase,
    companyId,
    ids.filter((id) => (twinsByRow.get(id)?.length ?? 0) === 0 && !ledgerHoldOf(ledgerHolding, id)),
    ruleContext.account,
    async (row) => {
      const outcome = await resolveCounterAccount(
        ruleContext,
        {
          transaktionstext: row.transaktionstext,
          belopp: Number(row.belopp_skatteverket),
          transaktionsdatum: row.transaktionsdatum,
        },
        readLedgerBalance(supabase, companyId, 'unknown'),
      )
      return outcome.kind === 'match' && !outcome.match.rotRutPayout
        ? counterLineOf(buildSkattekontoEntry(row, outcome.match, ruleContext.account), ruleContext.account)
        : null
    },
  )
  return { ruleContext, twinsByRow, ledgerHolding, directByRow }
}

/**
 * What the person reads for a row that failed with anything but a refusal of
 * this file: the sentence the registry has for the error (an account that is
 * not active in the chart, by number), else what our own code said of it.
 * The engine's errors are English and a failed query carries the database's
 * words: those are for the log, which has them from here alone.
 */
function rowFailure(err: unknown, companyId: string, transactionId: string): string {
  log.error('skattekonto row not booked', toError(err), { companyId, transactionId })
  return thrownRefusal(err).error
}

/**
 * Book several skattekonto rows in one server-side pass: draft + commit per
 * row so a successful row lands as a posted verifikat immediately (no orphan
 * drafts for the user to chase). Rules/entity_type are fetched once for the
 * whole batch.
 *
 * A row failure never aborts the loop: the caller gets a per-row result list
 * plus a summary and reports the aggregate. If the draft was created but the
 * commit failed (e.g. a mandatory-dimension policy), the draft is kept and
 * stays linked to the row: that degrades to the pre-existing
 * draft-then-review flow instead of deleting bookkeeping material.
 *
 * A row whose event the ledger already holds is skipped with
 * LEDGER_TWIN_EXISTS and its twins listed, or with LEDGER_COVER_EXISTS when
 * unlinked verifikat on 1630 hold it (ledgerHoldOf), or with
 * LEDGER_DIRECT_EXISTS when a bank verifikat without 1630 already books it
 * (skattekonto-direct.ts), unless its id is in `allowDuplicateIds` and a
 * `duplicateReason` is given: then it is booked and the verifikat notes the
 * reason. The twins of all rows are searched once
 * up front, and the holding is one bridge computation for the whole batch:
 * booking a row moves the same amount onto both sides of its date, so the
 * holding does not move while the other rows are booked.
 */
export async function bokforSkattekontoTransactionsBatch(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  ids: string[],
  options?: { allowDuplicateIds?: string[]; duplicateReason?: string; voucherSeries?: string },
): Promise<SkattekontoBatchResult> {
  const { ruleContext, twinsByRow, ledgerHolding, directByRow } = await readBatchContext(
    supabase,
    companyId,
    ids,
  ).catch((err: unknown) => {
    if (typeof err === 'object' && err !== null) thrownBeforeAnyRow.add(err)
    throw err
  })
  // An override without a reason is no override: the guard stays on.
  const reason = normaliseDuplicateReason(options?.duplicateReason)
  const allowDuplicate = new Set(reason ? (options?.allowDuplicateIds ?? []) : [])
  // A one-row batch is the inline single-row flow: attribute it as a normal
  // user acceptance; real bulk runs are attributed as bulk_accept.
  const commitMethod = ids.length === 1 ? 'user_accept' : 'bulk_accept'
  const results: SkattekontoBatchRowResult[] = []

  for (const id of ids) {
    let entry: JournalEntry
    try {
      entry = await bokforSkattekontoTransaction(
        supabase,
        companyId,
        userId,
        id,
        ruleContext,
        {
          // Batch rows commit immediately: never post an unsettled (kommande)
          // Skatteverket row into an immutable verifikat.
          requireSettled: true,
          ...(reason && allowDuplicate.has(id) ? { duplicateReason: reason } : {}),
          ...(options?.voucherSeries ? { voucherSeries: options.voucherSeries } : {}),
          ledgerTwins: twinsByRow.get(id),
          ledgerHolding,
          ledgerDirect: directByRow.get(id),
        },
      )
    } catch (err) {
      if (err instanceof SkattekontoBookingError) {
        results.push({
          id,
          ok: false,
          error_code: err.code,
          error_message: err.message,
          ...(err.ledgerTwins ? { ledger_twins: err.ledgerTwins } : {}),
          ...(err.ledgerCover ? { ledger_cover: err.ledgerCover } : {}),
          ...(err.ledgerDirect ? { ledger_direct: err.ledgerDirect } : {}),
        })
      } else {
        results.push({
          id,
          ok: false,
          error_code: 'UNKNOWN',
          error_message: rowFailure(err, companyId, id),
        })
      }
      continue
    }

    let committed: JournalEntry
    try {
      // The draft carries its event link already: the commit is commitEntry's own.
      committed = await postingPort.commitJournalEntry({
        supabase,
        companyId,
        userId,
        entryId: entry.id,
        commitMethod,
      })
      results.push({
        id,
        ok: true,
        journal_entry_id: committed.id,
        voucher_number: committed.voucher_number ?? null,
        voucher_series: committed.voucher_series ?? null,
      })
    } catch (err) {
      results.push({
        id,
        ok: false,
        journal_entry_id: entry.id,
        error_code: 'COMMIT_FAILED',
        error_message: rowFailure(err, companyId, id),
      })
      continue
    }
    // An inbetalning books the bank account (the __PRIMARY_SEK__ rule), and
    // the bank row of that payment is usually in already, dated a day or two
    // before Skatteverket's. The verifikat meets the open row as every door
    // that posts a verifikat does (lib/reconciliation/voucher-bank-link.ts):
    // left unmet, the row waits under Att bokföra with nothing proposed and
    // invites booking the payment a second time. Suggestions only: the
    // verifikat carries Skatteverket's date, so a row on that very date is as
    // likely another payment of the same amount. Best-effort: the verifikat
    // stands whatever happens there.
    await linkOpenBankRowsToVoucher(
      supabase,
      companyId,
      userId,
      {
        journalEntryId: committed.id,
        entryDate: committed.entry_date,
        lines: committed.lines ?? [],
        suggestOnly: true,
      },
      log,
    )
  }

  const succeeded = results.filter(r => r.ok).length
  return {
    results,
    summary: {
      total: results.length,
      succeeded,
      failed: results.length - succeeded,
    },
  }
}
