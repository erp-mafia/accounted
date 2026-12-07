import { chunk as chunked } from '@/lib/utils'
import type Stripe from 'stripe'
import type { SupabaseClient } from '@supabase/supabase-js'
import { getStripe } from '@/lib/stripe/client'
import { ingestTransactions } from '@/lib/transactions/ingest'
import { ensureManualCashAccount } from '@/lib/cash-accounts/service'
import { ensureChartAccount } from '@/lib/cash-accounts/invoice-payee'
import {
  PROVIDER_BALANCE_ACCOUNT,
  PROVIDER_BALANCE_DEFAULT_LEDGER,
  providerBalanceAccount,
  providerCurrencyBalanceName,
  providerCurrencyBalanceSlot,
} from '@/lib/cash-accounts/provider-balance'
import {
  providerBalanceLedger,
  providerBalanceLedgers,
  readProviderBalanceAccount,
  readProviderBalanceRows,
} from '@/lib/cash-accounts/provider-balance-read'
import { syncMappedAccounts } from '@/lib/import/account-sync'
import {
  connectionStartMs,
  isBeforeFirstAdvance,
  resolveWindowStartMs,
  type CursorWindowConnection,
} from '@/lib/feed-sync/cursor-window'
import { addDaysIso, stockholmWallTimeToUtc, todayIsoStockholm } from '@/lib/dates/iso'
import { ISO_DATE_RE } from '@/lib/invariants'
import { accountBalanceThrough } from '@/lib/bookkeeping/account-balance'
import { createLogger, type Logger } from '@/lib/logger'
import { roundOre } from '@/lib/money'
import { mapWithConcurrency } from '@/lib/concurrency'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { amountToOre } from '@/lib/transactions/external-id'
import { TIME_BUDGET_MS } from '@/lib/webshop-orders/order-cron'
import type { RawTransaction, TransactionMethod } from '@/types'
import { connectedAccountOptions, isRevokedConnectionError } from './connect'
import { markConnectionRevokedUpstream } from './revoked'
import type { StripeConnection } from '../types'

const defaultLog = createLogger('stripe/transaction-sync')

/**
 * Stripe balance-transaction sync: the connected Stripe balance treated as a
 * bank feed.
 *
 * The Stripe balance becomes a cash account on ledger 1686 (Fordringar för
 * kontokort och kuponger), or on the account the company chose for it
 * (stripeBalanceLedger), and the account's balance transactions land in the
 * transactions inbox exactly like PSD2 bank rows: deduped on external_id,
 * bound to the cash account so booking settles against its ledger account,
 * and categorized/booked by the user through the normal flows. Nothing here
 * auto-books.
 *
 * Row model (two-row gross+fee split): every balance transaction produces a
 * main row for its gross amount, plus a fee row (negative) when Stripe
 * deducted a fee. The feed then sums to Stripe's actual balance movements
 * (+gross -fee per charge, -net per payout), which is what makes the cash
 * account reconcile against the real Stripe balance.
 *
 * Managed Payments: on a sale Stripe made as the seller to the end customer
 * (Stripe Managed Payments, "Sold through Link"), Stripe collects the end
 * customer's VAT or sales tax, pays it on itself, and counts it inside the
 * transaction's fee (fee_details type `withheld_tax`). That tax gets a row of
 * its own, and the fee row keeps only Stripe's fees; the rows still sum to the
 * balance movement. Every row of such a sale (and of its refund) carries
 * `stripe_managed_payments`, read from the sale's PaymentIntent, so an agent
 * and the person can tell it from a sale the company made itself. How such a
 * sale is booked is not decided here.
 *
 * Cursor: stripe_connections.last_balance_txn_synced_at, re-polled with a
 * 24h overlap, which a run reads first as one window. From the cursor on it
 * reads in bounded windows (created in [gte, lt)), oldest first: it lists a
 * window to its end, ingests it and moves the cursor to the window's end
 * before the next one, so a run that stops loses at most the window it was
 * in and the next run goes on from the cursor. A window read in part is
 * never ingested: Stripe lists newest first, so the part holds the window's
 * newest transactions, and moving the cursor past it would skip the older
 * ones for good. Rereading is safe
 * because balance transactions are immutable and carry stable txn_... ids:
 * a re-seen transaction collides on (company_id, external_id) and is
 * skipped. The OAuth callback seeds the cursor with the connection moment;
 * older history is an explicit choice (POST /backfill moves the cursor back
 * to the start of a Swedish day). Every window is floored at the day after
 * the company lock date: rows behind the lock can never be booked and would
 * only be permanent inbox noise.
 *
 * Feed start (crm#1344): neither the connection moment nor a backfill day
 * may cut through the Stripe balance. Money Stripe paid out before the start
 * is in the bank and already booked from there; money still on the balance
 * is not, and the next payout carries it out against the balance's account.
 * So the run from a start reads that balance into the feed (planFetch) unless
 * that account already holds a balance in the ledger, in which case the books
 * carry it and the feed starts at Swedish midnight of the start day.
 *
 * Currency: the balance's cash account is kept in SEK, and a cash account
 * has exactly one currency. A Stripe account can also hold balances in other
 * currencies; Stripe states each balance transaction in the currency of its
 * balance and gives no kronor value for it. Such a row on the SEK account
 * could never be booked (the bank-booking guards refuse a row whose currency
 * differs from its cash account's), so each other currency's rows land on a
 * Stripe balance account of their own in that currency (stripeCurrencyCashAccount,
 * lib/cash-accounts/provider-balance.ts), where ingest gives each row the
 * Riksbank rate of its day, as on every currency account. They are counted
 * in `foreignCurrency`. The start rule above is read on the SEK account; a
 * currency's account reads its own open balance once, when it gets its first
 * rows (openCurrencyBalance in the sync), also when the currency first shows
 * up on a connection that has synced for long. A currency whose rows cannot
 * land (Stripe states it in other units than hundredths, or no account can
 * be had) is left out and counted in `foreignCurrencyLeftOut`, never holding
 * up the other currencies.
 */

/**
 * BAS ledger account for the Stripe balance cash account, until the company
 * chooses another one for it (stripeBalanceLedger).
 */
export const STRIPE_LEDGER_ACCOUNT = PROVIDER_BALANCE_DEFAULT_LEDGER
/** Currency of the Stripe balance cash account; see "Currency" above. */
const STRIPE_LEDGER_CURRENCY = PROVIDER_BALANCE_ACCOUNT.stripe.currency
/** BAS 2026 name for 1686; used when creating the chart account. */
const STRIPE_LEDGER_ACCOUNT_NAME = 'Fordringar för kontokort och kuponger'
/** transactions.import_source for Stripe feed rows. */
export const STRIPE_IMPORT_SOURCE = 'stripe'

/**
 * The ledger account the Stripe balance books on: the account the company
 * chose for it, else 1686 (lib/cash-accounts/provider-balance.ts). The feed's
 * cash account, the ledger its rows settle on, the start rule and the
 * backfill's coverage all read it. Throws when the cash accounts cannot be
 * read: rows bound to a guessed 1686 would split the balance again.
 */
export function stripeBalanceLedger(supabase: SupabaseClient, companyId: string): Promise<string> {
  return providerBalanceLedger(supabase, companyId, 'stripe')
}

/**
 * Every ledger account the Stripe balance books on: the SEK balance's
 * (stripeBalanceLedger) and each other currency's. A backfill starts after
 * the days the books already hold on any of them.
 */
export function stripeBalanceLedgers(supabase: SupabaseClient, companyId: string): Promise<string[]> {
  return providerBalanceLedgers(supabase, companyId, 'stripe')
}
/** Cursor re-poll overlap; external_id dedup makes duplicates no-ops. */
const CURSOR_OVERLAP_SECONDS = 24 * 60 * 60
/** Balance transactions per ingest chunk (each maps to at most 2 rows). */
const INGEST_CHUNK_SIZE = 200
/**
 * Balance transactions a run reads from where its cursor stood before it
 * stops: it starts no window that could take it past this, and the next run
 * goes on from the cursor. A bound on one run's work, never on what the feed
 * imports. Not counted: the re-read before the cursor (FetchPlan.wholeUntil),
 * which holds nothing the cursor can move past. One window can still take a
 * run past it: a single second, which cannot be split and is read whole (up
 * to WHOLE_WINDOW_PAGE_CAP) once the windows before it are in.
 */
const MAX_TXNS_PER_RUN = 10_000
/** Balance transactions per list call: Stripe's largest page. */
const LIST_PAGE_SIZE = 100
/**
 * Pages one window may take. A window with more is dropped, and since Stripe
 * lists newest first, the part it listed tells where the next one ends (see
 * syncStripeBalanceTransactions). A cut at the deadline loses ten pages at most.
 */
const WINDOW_PAGE_CAP = 10
const MAX_TXNS_PER_WINDOW = WINDOW_PAGE_CAP * LIST_PAGE_SIZE
/**
 * Pages a window that cannot be split may take: a first run's window before
 * its feed start, or a single second. One that holds more gets through no run.
 */
const WHOLE_WINDOW_PAGE_CAP = MAX_TXNS_PER_RUN / LIST_PAGE_SIZE
/** Span of a run's first window; a window under half full doubles the next. */
const FIRST_WINDOW_SECONDS = 7 * 86_400
/**
 * The longest one connection may take of the nightly runner's deadline, which
 * all its connections share (SyncOptions.fairShare), counted from its own
 * start. A connection that reaches it without moving its cursor does not fit
 * any run: its cursor stays, so it stays first in the cron's
 * oldest-cursor-first order, and without a share of its own it would take
 * every night's run from the connections behind it. That is a failure, not
 * a pause. A manual run's deadline is its own: it gets all of it.
 */
const FAIR_SHARE_MS = 120_000
/** After a pause that moved the cursor less than a day: a warning this far behind. */
const BEHIND_WARN_MS = 48 * 3_600_000
/** ...and an error, once, on the run that takes it this far behind. */
const BEHIND_ERROR_MS = 7 * 86_400_000
/**
 * What the connection says when no run can get through (the cron's runner
 * stores it after its lead sentence, lib/webshop-orders/order-cron.ts). It
 * promises no retry: this is for us to solve, and the error log is how we
 * hear of it.
 */
export const STRIPE_HISTORY_TOO_LARGE_MESSAGE =
  'Historiken hos Stripe är för stor för att hämtas automatiskt. Supporten har fått veta det.'
/**
 * Bound on one list call under a deadline: 25 s and one retry, so a page
 * started at the last moment ends within the minute the cron's budget leaves
 * inside maxDuration. The client's defaults (80 s, two retries) allow four
 * minutes for one page.
 */
const DEADLINE_PAGE_OPTIONS = { timeout: 25_000, maxNetworkRetries: 1 } as const

/** A Stripe call's options: bounded by DEADLINE_PAGE_OPTIONS under a deadline. */
function withDeadlineBounds(requestOptions: Stripe.RequestOptions, deadlineMs: number | undefined): Stripe.RequestOptions {
  return deadlineMs === undefined ? requestOptions : { ...requestOptions, ...DEADLINE_PAGE_OPTIONS }
}
/**
 * Longest time Stripe holds a charge before it can be paid out (a payout
 * schedule's delay_days stays within 30). A charge still on the balance when
 * the last payout before a feed start ran was created at most this long
 * before that payout.
 */
const MAX_PAYOUT_DELAY_SECONDS = 31 * 86_400
/**
 * How far back a feed start reads when the account had no payout before it:
 * then everything on it is still on the balance. Bounded so a dormant
 * account cannot ask for an unbounded scan.
 */
const NO_PAYOUT_LOOKBACK_SECONDS = 90 * 86_400
/** Payouts read to find the last one per currency before a feed start. */
const PAYOUT_PAGE_SIZE = 100

/**
 * ⚠️ STORED-KEY FORMATS. These are persisted to transactions.external_id and
 * dedup compares stored ids byte-for-byte, exactly like the Enable Banking
 * scheme in lib/transactions/external-id.ts. Changing either template
 * silently orphans every prior row and re-imports the whole feed on the next
 * sync. Locked by the frozen-format test in transaction-sync.test.ts; any
 * change MUST ship a coordinated backfill.
 */
export function stripeExternalId(stripeAccountId: string, balanceTxnId: string): string {
  return `stripe_${stripeAccountId}_${balanceTxnId}`
}

/** Fee-split row id for a balance transaction (see stripeExternalId). */
export function stripeFeeExternalId(stripeAccountId: string, balanceTxnId: string): string {
  return `stripe_${stripeAccountId}_${balanceTxnId}_fee`
}

/** Row id for the tax Stripe withheld on a Managed Payments sale (see stripeExternalId). */
export function stripeWithheldTaxExternalId(stripeAccountId: string, balanceTxnId: string): string {
  return `stripe_${stripeAccountId}_${balanceTxnId}_withheld_tax`
}

export interface StripeTransactionSyncSummary {
  /** Balance transactions listed from Stripe. */
  fetched: number
  /** New inbox rows inserted. */
  imported: number
  /** Rows skipped by external_id / content dedup. */
  duplicates: number
  errors: number
  /**
   * Processed balance transactions in another currency than SEK, imported on
   * the Stripe balance's account in their own currency.
   */
  foreignCurrency: number
  /**
   * Balance transactions in another currency than SEK left out of the run:
   * Stripe states the currency's amounts in other units than hundredths, or
   * its balance account could not be had. Logged as an error.
   */
  foreignCurrencyLeftOut: number
  /**
   * Set when the run stopped before the end of its range: the caller's time
   * budget ran out, or the run read MAX_TXNS_PER_RUN. The cursor holds what
   * was ingested, and the next run goes on from there.
   */
  deadlineReached?: boolean
  /** Set when the connection turned out to be revoked upstream. */
  revoked?: boolean
}

/**
 * The Swedish calendar day of a Stripe timestamp. The verifikation carries
 * the date of the affärshändelse (BFL 5 kap 7 §), which for a Swedish
 * company is the Swedish day: a payment at 00:30 in Stockholm belongs to
 * that day, not to the UTC day before it (which can be another month or
 * fiscal year, and another daily samlingsverifikat).
 */
function isoDate(epochSeconds: number): string {
  return todayIsoStockholm(new Date(epochSeconds * 1000))
}

/** Midnight in Stockholm at the start of a Swedish calendar day (epoch ms). */
function stockholmDayStartMs(isoDay: string): number {
  return stockholmWallTimeToUtc(isoDay, '00:00').getTime()
}

/** Minimal shape shared by live Stripe objects and test fixtures. */
export type BalanceTxnLike = Pick<Stripe.BalanceTransaction, 'id' | 'type' | 'fee'> & {
  amount: number
  currency: string
  created: number
  /** When the funds become payable; live objects always carry it. */
  available_on?: number
  description?: string | null
  reporting_category?: string
  source?: Stripe.BalanceTransaction['source']
  /** Stripe's breakdown of `fee`; live objects always carry it. */
  fee_details?: Array<Pick<Stripe.BalanceTransaction.FeeDetail, 'amount' | 'currency' | 'type'>>
}

/** The id of an expandable Stripe reference: the id itself, or the expanded object's. */
function sourceId(source: string | { id: string } | null | undefined): string | null {
  if (!source) return null
  return typeof source === 'string' ? source : source.id
}

/** Expanded charge behind a charge/payment balance transaction, if present. */
function chargeOf(txn: BalanceTxnLike): Stripe.Charge | null {
  const source = txn.source
  if (!source || typeof source === 'string') return null
  return source.object === 'charge' ? (source as Stripe.Charge) : null
}

/**
 * The tax Stripe withheld inside a balance transaction's fee, in Stripe's
 * minor unit: the end customer's VAT or sales tax on a Managed Payments sale,
 * which Stripe collects as the seller and pays on itself (Stripe's reports:
 * "This amount is already included within the fee column"). 0 on every other
 * transaction. Only details in the transaction's own currency count, so the
 * split rows always sum to the balance movement.
 */
export function withheldTaxOf(txn: Pick<BalanceTxnLike, 'currency' | 'fee_details'>): number {
  let withheld = 0
  for (const detail of txn.fee_details ?? []) {
    if (detail.type === 'withheld_tax' && detail.currency.toLowerCase() === txn.currency.toLowerCase()) {
      withheld += detail.amount
    }
  }
  return withheld
}

/**
 * The PaymentIntent behind a sale or a refund on the balance, from the
 * expanded source: a charge's or a refund's own payment_intent. Null on every
 * other transaction, and on a charge made without one.
 */
function paymentIntentIdOf(txn: BalanceTxnLike): string | null {
  const source = txn.source
  if (!source || typeof source === 'string') return null
  if (source.object !== 'charge' && source.object !== 'refund') return null
  return sourceId((source as Stripe.Charge | Stripe.Refund).payment_intent)
}

/** An ISO 3166-1 alpha-2 code as Stripe states it, upper case; null for anything else. */
function countryCode(value: string | null | undefined): string | null {
  const code = (value ?? '').trim().toUpperCase()
  return /^[A-Z]{2}$/.test(code) ? code : null
}

/**
 * The buyer's two countries on the charge behind a sale: the billing
 * address's and the card's. Kept apart, never folded into one: they can
 * differ, and the moms of the sale needs to see when they do. Null where
 * the charge states none, and on every row that is no sale (a refund's
 * charge is not expanded, a fee or payout has no buyer).
 */
function buyerCountries(txn: BalanceTxnLike): { billing_country: string | null; card_country: string | null } {
  const charge = chargeOf(txn)
  return {
    billing_country: countryCode(charge?.billing_details?.address?.country),
    card_country: countryCode(charge?.payment_method_details?.card?.country),
  }
}

/**
 * Swedish-first display title per balance-transaction type. Deterministic
 * from immutable Stripe data (charges never change payer name after
 * creation), so the same transaction always derives the same description:
 * important because the content-dedup bridge keys off it.
 */
function describeBalanceTxn(txn: BalanceTxnLike): string {
  switch (txn.type) {
    case 'charge':
    case 'payment': {
      const charge = chargeOf(txn)
      const detail =
        charge?.billing_details?.name?.trim() ||
        charge?.description?.trim() ||
        sourceId(txn.source)
      return detail ? `Stripe-betalning ${detail}` : 'Stripe-betalning'
    }
    case 'refund':
    case 'payment_refund':
    case 'payment_failure_refund':
      return 'Stripe-återbetalning'
    case 'adjustment':
      // Disputes surface as adjustments; the reporting_category tells them apart.
      if (txn.reporting_category === 'dispute') return 'Stripe-tvist'
      return txn.description ? `Stripe-justering: ${txn.description}` : 'Stripe-justering'
    case 'payout':
      // Carries the po_ id so the row reads as the same event as the bank
      // deposit of that payout. Never reword: content dedup keys off it.
      return `Stripe-utbetalning ${sourceId(txn.source) ?? txn.id}`
    default:
      return txn.description ? `Stripe: ${txn.description}` : `Stripe ${txn.type}`
  }
}

/**
 * Payment rail per balance-transaction type: Stripe's `type` is a structured
 * discriminator, so the feed sets transaction_method explicitly instead of
 * letting the ingest boundary guess from the description string. Charges and
 * their refunds travel the card rail; payouts are transfers to the bank
 * account; Stripe's own billing/tax deductions are fees; disputes surface as
 * adjustments. Unknown types return null (unclassified).
 */
function methodForBalanceTxn(txn: BalanceTxnLike): TransactionMethod | null {
  // Widened to string: live Stripe sends types the SDK union doesn't model
  // (e.g. 'tax' for automatic-tax deductions).
  switch (txn.type as string) {
    case 'charge':
    case 'payment':
    case 'refund':
    case 'payment_refund':
    case 'payment_failure_refund':
      return 'card'
    case 'payout':
      return 'transfer'
    case 'stripe_fee':
    case 'stripe_fx_fee':
    case 'tax':
      return 'fee'
    case 'adjustment':
      return 'adjustment'
    default:
      return null
  }
}

/**
 * Map one balance transaction to its feed row(s): a main row for the gross
 * amount, a separate negative fee row when Stripe deducted a fee of its own,
 * and a negative row for the tax Stripe withheld inside that fee on a Managed
 * Payments sale. Dates use `created` (when the money moved: the economic
 * event), NOT `available_on` (Stripe's internal settlement schedule, days
 * later): booked entries, invoice matching, and month boundaries all want the
 * payment date.
 *
 * `managedPayments` marks every row of a sale Stripe made as the seller (the
 * sync reads it off the PaymentIntent). `keepFeeWhole` maps a transaction
 * whose fee row was stored, tax inside, before the feed split the tax out:
 * a tax row beside that fee row would count the tax twice.
 */
export function mapBalanceTransaction(
  stripeAccountId: string,
  txn: BalanceTxnLike,
  options: { managedPayments?: boolean; keepFeeWhole?: boolean } = {},
): RawTransaction[] {
  const description = describeBalanceTxn(txn)
  const base = {
    date: isoDate(txn.created),
    currency: txn.currency.toUpperCase(),
    import_source: STRIPE_IMPORT_SOURCE,
    ...(options.managedPayments ? { stripe_managed_payments: true } : {}),
  }
  const withheld = options.keepFeeWhole ? 0 : withheldTaxOf(txn)
  const rows: RawTransaction[] = [
    {
      ...base,
      description,
      amount: roundOre(txn.amount / 100),
      external_id: stripeExternalId(stripeAccountId, txn.id),
      transaction_method: methodForBalanceTxn(txn),
      ...buyerCountries(txn),
    },
  ]
  /** A deduction Stripe made from the transaction, on a row of its own. */
  const deduction = (minor: number, label: string, externalId: string): void => {
    if (!minor) return
    rows.push({
      ...base,
      description: `${label} (${description})`,
      amount: roundOre(-minor / 100),
      external_id: externalId,
      transaction_method: 'fee',
    })
  }
  // Stripe's own fees: the fee less the tax it withheld inside it.
  deduction(txn.fee - withheld, 'Stripe-avgift', stripeFeeExternalId(stripeAccountId, txn.id))
  deduction(withheld, 'Moms som Stripe redovisar', stripeWithheldTaxExternalId(stripeAccountId, txn.id))
  return rows
}

/** PaymentIntents read from Stripe at a time while marking Managed Payments sales. */
const PAYMENT_INTENT_LOOKUP_CONCURRENCY = 8
/**
 * Checkout Sessions the probe reads: the account's newest. One with Managed
 * Payments switched on is enough, and most accounts answer no every run, so
 * the page is kept short.
 */
const MANAGED_PAYMENTS_PROBE_SESSIONS = 10

/** What one chunk's transactions need beside their own data. */
interface ManagedPaymentsMarks {
  /** Transactions of a sale Stripe made under Managed Payments: every row is marked. */
  managed: Set<string>
  /** Transactions whose fee row is stored whole, tax inside (mapBalanceTransaction keepFeeWhole). */
  wholeFee: Set<string>
}

const NO_MARKS: ManagedPaymentsMarks = { managed: new Set(), wholeFee: new Set() }

/**
 * Managed Payments for one run: which sales Stripe made as the seller, read
 * per chunk. The PaymentIntent says so (`managed_payments.enabled`); the
 * balance transaction does not, and `withheld_tax` alone misses a sale on
 * which Stripe withheld nothing (one to a business).
 *
 * - The intents are read only for an account that uses Managed Payments:
 *   one whose transactions carry withheld tax, or whose newest Checkout
 *   Sessions have it switched on. That probe is one call per run, made only
 *   when a chunk has a sale. A probe that fails for any reason but a severed
 *   connection counts as no, the feed as it was before Managed Payments.
 * - One read of the rows already stored: a sale with no row left to store
 *   (the 24h overlap, a re-read) needs no PaymentIntent, and a fee row
 *   stored whole keeps its tax inside it.
 * - Every call is bounded by the run's deadline. When the deadline comes
 *   before every intent is read, the answer is null and the chunk is not
 *   ingested: the cursor stays, and the next run marks the sale instead of
 *   storing it unmarked for good. A failed read fails the run for the same
 *   reason.
 *
 * Not one expand of data.source.payment_intent on the listing: Stripe
 * documents a nested expansion through `source` only for one source type at
 * a time, and the listing mixes charges, refunds and payouts; an expansion
 * Stripe refused would stop the feed for every Stripe company.
 */
function managedPaymentsMarks(
  stripe: Pick<Stripe, 'checkout' | 'paymentIntents'>,
  supabase: SupabaseClient,
  connection: StripeConnection,
  requestOptions: Stripe.RequestOptions,
  deadlineMs: number | undefined,
  log: Logger,
): (txns: BalanceTxnLike[]) => Promise<ManagedPaymentsMarks | null> {
  const account = connection.stripe_account_id!
  let usesIt: Promise<boolean> | null = null
  const intents = new Map<string, boolean>()

  const probe = async (): Promise<boolean> => {
    try {
      const page = await stripe.checkout.sessions.list({ limit: MANAGED_PAYMENTS_PROBE_SESSIONS }, requestOptions)
      return page.data.some((session) => session.managed_payments?.enabled === true)
    } catch (err) {
      if (isRevokedConnectionError(err)) throw err
      log.warn('managed payments probe failed; sales are left unmarked', {
        connectionId: connection.id,
        error: err instanceof Error ? err.message : String(err),
      })
      return false
    }
  }

  return async (txns) => {
    const sales = txns.flatMap((txn) => {
      const intent = paymentIntentIdOf(txn)
      return intent ? [{ txn, intent }] : []
    })
    const taxed = txns.filter((txn) => withheldTaxOf(txn) !== 0)
    if (taxed.length > 0) usesIt = Promise.resolve(true)
    if (sales.length === 0 && taxed.length === 0) return NO_MARKS
    if (!(await (usesIt ??= probe()))) return NO_MARKS

    const rowIds = (txn: BalanceTxnLike, keepFeeWhole: boolean) =>
      mapBalanceTransaction(account, txn, { keepFeeWhole }).map((row) => row.external_id)
    const { data, error } = await readInSlices<{ external_id: string; amount: number | string }>(
      [...new Set([...sales.map(({ txn }) => txn), ...taxed].flatMap((txn) => rowIds(txn, false)))],
      (slice) =>
        supabase
          .from('transactions')
          .select('external_id, amount')
          .eq('company_id', connection.company_id)
          .in('external_id', slice),
    )
    // Better no run than a tax counted twice: the next run reads it again.
    if (error) throw new Error(`stored Stripe rows could not be read: ${error.message}`)
    const stored = new Map(data.map((row) => [row.external_id, amountToOre(row.amount)]))
    const wholeFee = new Set(
      taxed
        .filter((txn) => stored.get(stripeFeeExternalId(account, txn.id)) === -txn.fee)
        .map((txn) => txn.id),
    )
    const toStore = sales.filter(({ txn }) => rowIds(txn, wholeFee.has(txn.id)).some((id) => !stored.has(id)))

    const unread = [...new Set(toStore.map(({ intent }) => intent))].filter((id) => !intents.has(id))
    await mapWithConcurrency(unread, PAYMENT_INTENT_LOOKUP_CONCURRENCY, async (id) => {
      if (deadlineMs !== undefined && Date.now() >= deadlineMs) return
      const intent = await stripe.paymentIntents.retrieve(id, {}, requestOptions)
      intents.set(id, intent.managed_payments?.enabled === true)
    })
    if (unread.some((id) => !intents.has(id))) return null

    return {
      managed: new Set(toStore.filter(({ intent }) => intents.get(intent) === true).map(({ txn }) => txn.id)),
      wholeFee,
    }
  }
}

/**
 * Currencies Stripe states in hundredths whatever the runtime's currency data
 * says (docs.stripe.com/currencies, "Special cases"): ISK and UGX have no
 * minor unit in ISO 4217 (an amount of 500 is 5 ISK), and HUF and TWD are
 * two-decimal in Stripe's API although newer CLDR data gives them none.
 * Named here so the answer does not depend on the Node version's ICU data.
 */
const STRIPE_HUNDREDTHS_EXCEPTIONS = new Set(['HUF', 'ISK', 'TWD', 'UGX'])

/**
 * Whether Stripe states a currency's amounts in hundredths, so that amount /
 * 100 is the amount (mapBalanceTransaction). Zero-decimal currencies (JPY:
 * an amount of 500 is 500 JPY) and three-decimal ones (KWD) are not: their
 * rows are left out rather than imported at the wrong size.
 */
export function stripeAmountsInHundredths(currency: string): boolean {
  const code = currency.toUpperCase()
  if (STRIPE_HUNDREDTHS_EXCEPTIONS.has(code)) return true
  try {
    return new Intl.NumberFormat('en', { style: 'currency', currency: code }).resolvedOptions().maximumFractionDigits === 2
  } catch {
    // Safe: a code Intl does not know as a currency is not one Stripe states
    // in hundredths, and the caller logs every row it leaves out for it.
    return false
  }
}

/**
 * Whether a balance transaction can land on the balance's SEK cash account:
 * only one in SEK (see "Currency" in the header).
 */
export function isLedgerCurrency(txn: Pick<BalanceTxnLike, 'currency'>): boolean {
  return txn.currency.toUpperCase() === STRIPE_LEDGER_CURRENCY
}

/**
 * Moves the cursor forward to `ms`, never back; true when it moved. Progress
 * also clears error_message, as in the webshop order syncs: a failure the
 * nightly run wrote on the connection is over once a sync (the button's too)
 * gets through.
 */
async function advanceWatermark(
  supabase: SupabaseClient,
  connection: StripeConnection,
  ms: number,
): Promise<boolean> {
  const current = connection.last_balance_txn_synced_at
    ? Date.parse(connection.last_balance_txn_synced_at)
    : Number.NEGATIVE_INFINITY
  if (!(ms > current)) return false
  const iso = new Date(ms).toISOString()
  await supabase
    .from('stripe_connections')
    .update({ last_balance_txn_synced_at: iso, error_message: null })
    .eq('id', connection.id)
  connection.last_balance_txn_synced_at = iso
  return true
}

/** One window's listing, whole only when neither `cut` nor `overflow` is set. */
interface WindowListing {
  /**
   * The window's transactions the plan keeps, oldest first. After an
   * overflow: its listed, newest part only (see listWindow). After a cut:
   * nothing.
   */
  kept: BalanceTxnLike[]
  /** Balance transactions listed, kept or not. */
  listed: number
  /** The oldest `created` listed (epoch seconds); null when nothing was. */
  oldest: number | null
  /** The deadline came before the window's end. */
  cut: boolean
  /** The window took its page cap and Stripe had more: the rest was not listed. */
  overflow: boolean
}

/**
 * Lists one window, created in [gte, lt), page by page (newest first, as
 * Stripe returns them), checking the caller's deadline before each page. One
 * awaited autoPagingToArray could not be stopped: up to 100 requests ran to
 * the end whatever was left of the cron's budget, and a kill at the route's
 * maxDuration takes the rest of the run's connections with it.
 *
 * A cut or an overflow leaves the window's newest part only: the cursor must
 * not pass the older transactions behind that part. A cut returns nothing; an
 * overflow stops at the page cap without asking for one more, and returns its
 * listed part, which only a re-read behind the cursor may ingest.
 */
async function listWindow(
  stripe: Pick<Stripe, 'balanceTransactions'>,
  window: { gte: number; lt: number },
  keep: FetchPlan['keep'],
  requestOptions: Stripe.RequestOptions,
  deadlineMs: number | undefined,
  pageCap: number,
): Promise<WindowListing> {
  const kept: BalanceTxnLike[] = []
  let listed = 0
  let oldest: number | null = null
  const pageOptions = withDeadlineBounds(requestOptions, deadlineMs)
  let startingAfter: string | undefined
  for (let pages = 0; ; pages++) {
    if (pages === pageCap) {
      kept.sort((a, b) => a.created - b.created)
      return { kept, listed, oldest, cut: false, overflow: true }
    }
    if (deadlineMs !== undefined && Date.now() >= deadlineMs) return { kept: [], listed, oldest, cut: true, overflow: false }
    const page = await stripe.balanceTransactions.list(
      {
        created: { gte: window.gte, lt: window.lt },
        limit: LIST_PAGE_SIZE,
        expand: ['data.source'],
        ...(startingAfter ? { starting_after: startingAfter } : {}),
      },
      pageOptions,
    )
    listed += page.data.length
    for (const txn of page.data) {
      if (oldest === null || txn.created < oldest) oldest = txn.created
      if (keep(txn)) kept.push(txn)
    }
    if (!page.has_more || page.data.length === 0) break
    startingAfter = page.data[page.data.length - 1].id
  }
  // Oldest first: the cursor moves through the window in time order.
  kept.sort((a, b) => a.created - b.created)
  return { kept, listed, oldest, cut: false, overflow: false }
}

/**
 * The cursor-window view of a connection (see lib/feed-sync/cursor-window).
 * Its start is the feed start the feed has read the open balance of, when one
 * is recorded (a backfill's day): a cursor past it is a later run, so a
 * backfill paused partway resumes from its cursor instead of reading the
 * balance there as a new start.
 */
function cursorWindowOf(connection: StripeConnection): CursorWindowConnection {
  return {
    cursor: connection.last_balance_txn_synced_at,
    connectedAt: connection.balance_txn_feed_start ?? connection.connected_at,
    createdAt: connection.created_at,
  }
}

const toSeconds = (ms: number) => Math.max(0, Math.floor(ms / 1000))

/**
 * Start (epoch ms) of the first Swedish day after the company lock date, or
 * 0 when nothing is locked: rows on/before the lock date are unbookable by
 * the enforce_company_lock_date trigger. Swedish midnight, because rows are
 * dated on the Swedish day.
 */
async function firstBookableMs(supabase: SupabaseClient, companyId: string): Promise<number> {
  const { data: settings } = await supabase
    .from('company_settings')
    .select('bookkeeping_locked_through')
    .eq('company_id', companyId)
    .maybeSingle()
  const lockThrough = (settings as { bookkeeping_locked_through?: string | null } | null)
    ?.bookkeeping_locked_through
  if (!lockThrough || !ISO_DATE_RE.test(lockThrough)) return 0
  const ms = stockholmDayStartMs(addDaysIso(lockThrough, 1))
  return Number.isFinite(ms) ? ms : 0
}

/** What one run lists from Stripe, and which listed transactions it keeps. */
export interface FetchPlan {
  /** created.gte of the run's first window (epoch seconds). */
  gte: number
  /**
   * Where the cursor stands (epoch seconds): a later run's cursor, or a first
   * run's feed start. What the run reads before it (the 24h overlap, or the
   * open balance at a feed start) is one window, never split and not counted
   * against MAX_TXNS_PER_RUN, as main read the overlap: the cursor cannot
   * record progress there. An overlap too large for one window is only a
   * re-read: its older part is skipped. An open balance too large for one
   * fails the run.
   */
  wholeUntil: number
  /** False for a listed transaction the feed must leave out. */
  keep: (txn: BalanceTxnLike) => boolean
  /** The run reads the open balance at its feed start, in every currency (planFetch). */
  opensBalance?: boolean
}

const keepAll = () => true

/**
 * The newest payout per currency created before `beforeSec`, as its
 * `created` (epoch seconds). A payout takes everything payable when it is
 * created off the balance, so funds that became payable after the last one
 * were still on the balance at `beforeSec`. Failed and cancelled payouts
 * count too: the money they return comes back as its own
 * payout_failure/payout_cancel transaction after them.
 */
async function lastPayoutPerCurrency(
  stripe: Pick<Stripe, 'payouts'>,
  requestOptions: Stripe.RequestOptions,
  beforeSec: number,
): Promise<Map<string, number>> {
  const page = await stripe.payouts.list(
    { created: { lt: beforeSec }, limit: PAYOUT_PAGE_SIZE },
    requestOptions,
  )
  const last = new Map<string, number>()
  for (const payout of page.data) {
    const currency = payout.currency.toLowerCase()
    last.set(currency, Math.max(last.get(currency) ?? 0, payout.created))
  }
  return last
}

/**
 * Where a run starts reading, and what it keeps (crm#1344).
 *
 * Once the cursor has passed the connection moment, a run reads from its
 * cursor minus the 24h overlap and keeps everything; the overlap is one
 * window (FetchPlan.wholeUntil).
 *
 * Until then the cursor is a feed start: the connection moment the OAuth
 * callback seeded, or the day a backfill chose. A feed start must not cut
 * through the Stripe balance. Money Stripe paid out before it is in the bank
 * and booked from there; money still on the balance is not, and the next
 * payout takes it out against the balance's account (`balanceLedger`, 1686
 * unless the company chose its own): left out of the feed, that payout never
 * adds up and the sales in it are never booked. So the balance at the start
 * has to reach the books exactly once:
 * - that account already has a balance in the ledger at the end of the day
 *   before the start day (kept by hand, imported, or an earlier connection;
 *   read as the balance sheet reads it, from its latest ingående balans, so a
 *   chosen account with imported years is not summed once per year): the
 *   books carry it, and the feed starts at Swedish midnight of the start day,
 *   as the panel promises. A failed ledger read takes this path too: it never
 *   reads more than the feed did before.
 * - it is empty: the run also reads every transaction that was still on
 *   the balance at the start, i.e. made payable after the last payout before
 *   it, and never an earlier payout itself.
 * Either way, what the run reads before the feed start is one window
 * (FetchPlan.wholeUntil). external_id dedup keeps a rerun from the same start
 * idempotent. Every window is floored at the day after the company lock date.
 *
 * Null when `deadlineMs` passed before the payout list: the run stops there.
 */
export async function planFetch(
  supabase: SupabaseClient,
  connection: StripeConnection,
  stripe: Pick<Stripe, 'payouts'>,
  requestOptions: Stripe.RequestOptions,
  balanceLedger: string,
  log: Logger = defaultLog,
  deadlineMs?: number,
): Promise<FetchPlan | null> {
  const floorMs = await firstBookableMs(supabase, connection.company_id)
  const window = cursorWindowOf(connection)
  if (!isBeforeFirstAdvance(window)) {
    const fromMs = resolveWindowStartMs(window, CURSOR_OVERLAP_SECONDS * 1000)
    return {
      gte: toSeconds(Math.max(fromMs, floorMs)),
      wholeUntil: toSeconds(Date.parse(window.cursor!)),
      keep: keepAll,
    }
  }

  const cursorMs = window.cursor ? Date.parse(window.cursor) : Number.NaN
  const startSec = Math.floor((Number.isFinite(cursorMs) ? cursorMs : connectionStartMs(window)) / 1000)
  const startDay = isoDate(startSec)
  const fromStartDay: FetchPlan = {
    gte: toSeconds(Math.max(stockholmDayStartMs(startDay), floorMs)),
    wholeUntil: startSec,
    keep: keepAll,
  }

  let ledgerBalance: number | null
  try {
    ledgerBalance = await accountBalanceThrough(supabase, connection.company_id, balanceLedger, addDaysIso(startDay, -1))
  } catch (err) {
    // The ingående balans could not be read: a failed read, as above.
    log.warn('ledger balance unreadable; the feed starts at the start day', {
      connectionId: connection.id,
      error: err instanceof Error ? err.message : String(err),
    })
    ledgerBalance = null
  }
  if (ledgerBalance === null || ledgerBalance !== 0) return fromStartDay

  if (deadlineMs !== undefined && Date.now() >= deadlineMs) return null
  let lastPayout: Map<string, number>
  try {
    lastPayout = await lastPayoutPerCurrency(stripe, withDeadlineBounds(requestOptions, deadlineMs), startSec)
  } catch (err) {
    if (isRevokedConnectionError(err)) throw err
    log.warn('payout list failed; the feed starts at the start day', {
      connectionId: connection.id,
      error: err instanceof Error ? err.message : String(err),
    })
    return fromStartDay
  }

  const swept = [...lastPayout.values()]
  const listFromSec =
    swept.length > 0
      ? Math.min(...swept) - MAX_PAYOUT_DELAY_SECONDS
      : startSec - NO_PAYOUT_LOOKBACK_SECONDS
  return {
    gte: toSeconds(Math.max(listFromSec * 1000, floorMs)),
    wholeUntil: startSec,
    opensBalance: true,
    keep: (txn) => {
      if (txn.created >= startSec) return true
      if (txn.type === 'payout') return false
      const sweptAt = lastPayout.get(txn.currency.toLowerCase())
      return sweptAt === undefined || (txn.available_on ?? txn.created) > sweptAt
    },
  }
}

/**
 * The Stripe balance cash account a batch of rows settles on, its id and its
 * number: the account the company chose, else the one the feed made on 1686,
 * made now when there is none (source manual so a later remap/promotion
 * follows the normal cash-account rules). With `seedChart`, on a first run
 * that books on 1686, also makes sure 1686 is in the chart of accounts: the
 * booking dialog and AccountPicker only list chart accounts. An account the
 * company chose is in the chart already: the change that chose it put it
 * there. Read for every batch: the account can move between two.
 */
async function stripeBalanceCashAccount(
  supabase: SupabaseClient,
  connection: StripeConnection,
  seedChart: boolean,
  log: Logger,
): Promise<{ id: string; ledger: string }> {
  const chosen = await readProviderBalanceAccount(supabase, connection.company_id, 'stripe')
  const account = chosen
    ? { id: chosen.id, ledger: chosen.ledger_account }
    : {
        id: await ensureManualCashAccount(
          supabase,
          connection.company_id,
          STRIPE_LEDGER_ACCOUNT,
          STRIPE_LEDGER_CURRENCY,
          PROVIDER_BALANCE_ACCOUNT.stripe.name,
        ),
        ledger: STRIPE_LEDGER_ACCOUNT,
      }
  if (seedChart && account.ledger === STRIPE_LEDGER_ACCOUNT) {
    const sync = await syncMappedAccounts(
      supabase,
      connection.company_id,
      connection.user_id,
      [
        {
          sourceAccount: STRIPE_LEDGER_ACCOUNT,
          sourceName: STRIPE_LEDGER_ACCOUNT_NAME,
          targetAccount: STRIPE_LEDGER_ACCOUNT,
          targetName: STRIPE_LEDGER_ACCOUNT_NAME,
          confidence: 1,
          matchType: 'exact',
          isOverride: false,
        },
      ],
      false,
    )
    if (sync.error) {
      // Rows still import and bind to the cash account; only the chart
      // listing is affected (the account can be added manually), so this is
      // deliberately non-fatal.
      log.warn('chart sync for 1686 failed', {
        companyId: connection.company_id,
        error: sync.error,
      })
    }
  }
  return account
}

/**
 * The Stripe balance account in another currency than SEK, its id and its
 * number: the cash account marked as Stripe's balance in that currency, made
 * now when there is none (lib/cash-accounts/provider-balance.ts). A new one
 * goes on a 19xx number the chart already names after it ("Stripe-saldo USD")
 * and no cash account holds, else on the first free-use bank account
 * (1931-1959) that no cash account holds and the chart does not name, and is
 * named after the balance and its currency. It is never an invoice payee and
 * never primary. The cash account is written before its chart row, so a
 * refused write leaves nothing behind; a failed chart write is logged and the
 * rows still bind to the account, as for the SEK balance. Two runs that make
 * it at once meet on the unique indexes: the loser reads the winner's
 * account. Throws when none can be had.
 */
/**
 * The deliberate refusal to give a currency its own account: every number in
 * 1931-1959 is taken. Its rows are left out and the cursor moves on; any
 * other failure to get the account (a read or write that failed) holds the
 * cursor so the next run reads those rows again.
 */
export class NoFreeCurrencyAccountError extends Error {}

async function stripeCurrencyCashAccount(
  supabase: SupabaseClient,
  connection: StripeConnection,
  currency: string,
  log: Logger,
): Promise<{ id: string; ledger: string }> {
  const rows = await readProviderBalanceRows(supabase, connection.company_id)
  const existing = providerBalanceAccount(rows, 'stripe', currency)
  if (existing) return { id: existing.id, ledger: existing.ledger_account }

  const { data: chartRows, error: chartError } = await supabase
    .from('chart_of_accounts')
    .select('account_number, account_name')
    .eq('company_id', connection.company_id)
    .like('account_number', '19%')
  if (chartError) throw new Error(`chart of accounts unreadable: ${chartError.message}`)
  const chart = (chartRows ?? []) as Array<{ account_number: string; account_name: string | null }>
  const taken = new Set(rows.map((row) => row.ledger_account))
  const name = providerCurrencyBalanceName('stripe', currency)
  const named = chart.find((row) => row.account_name === name && !taken.has(row.account_number))?.account_number
  const ledger = named ?? providerCurrencyBalanceSlot(taken, chart.map((row) => row.account_number))
  if (!ledger) {
    throw new NoFreeCurrencyAccountError(
      `Stripe-saldot i ${currency.toUpperCase()} behöver ett eget konto, men alla konton 1931-1959 används redan.`,
    )
  }

  const { data: created, error: insertError } = await supabase
    .from('cash_accounts')
    .insert({
      company_id: connection.company_id,
      ledger_account: ledger,
      currency: currency.toUpperCase(),
      name,
      enabled: true,
      is_primary: false,
      invoice_payee: false,
      source: 'manual',
      payment_provider: 'stripe',
    })
    .select('id')
    .single()
  if (insertError || !created) {
    if (insertError?.code === '23505') {
      // Another run made it first, or took the number: the account is read again.
      const winner = providerBalanceAccount(await readProviderBalanceRows(supabase, connection.company_id), 'stripe', currency)
      if (winner) return { id: winner.id, ledger: winner.ledger_account }
    }
    throw new Error(`stripe balance account in ${currency.toUpperCase()} not created: ${insertError?.message ?? 'no row'}`)
  }
  log.info('stripe balance account created for a currency', {
    connectionId: connection.id,
    currency: currency.toUpperCase(),
    ledger,
  })
  if (!named) {
    try {
      await ensureChartAccount(supabase, connection.company_id, connection.user_id, ledger, name)
    } catch (chartWriteError) {
      // Rows still import and bind to the cash account; only the chart
      // listing is affected (the account can be added by hand).
      log.warn('chart sync for a stripe currency balance failed', {
        companyId: connection.company_id,
        ledger,
        error: chartWriteError instanceof Error ? chartWriteError.message : String(chartWriteError),
      })
    }
  }
  return { id: (created as { id: string }).id, ledger }
}

export interface SyncOptions {
  /**
   * The deadline is the nightly runner's, shared with the connections behind
   * this one: take at most FAIR_SHARE_MS of it. Without it, as for "Synka nu"
   * and a backfill, the deadline is all this connection's own.
   */
  fairShare?: boolean
}

export async function syncStripeBalanceTransactions(
  supabase: SupabaseClient,
  connection: StripeConnection,
  log: Logger = defaultLog,
  /**
   * Absolute deadline (epoch ms) from the caller's time budget, checked
   * before each Stripe call and each ingest chunk. The cursor advances only
   * over what was ingested, so the next run resumes where this one stopped.
   */
  deadlineMs?: number,
  options: SyncOptions = {},
): Promise<StripeTransactionSyncSummary> {
  const summary: StripeTransactionSyncSummary = {
    fetched: 0,
    imported: 0,
    duplicates: 0,
    errors: 0,
    foreignCurrency: 0,
    foreignCurrencyLeftOut: 0,
  }
  if (!connection.stripe_account_id || connection.status !== 'active') return summary

  const stripe = getStripe()
  const requestOptions = connectedAccountOptions(connection.stripe_account_id)
  const syncStartMs = Date.now()
  const view = cursorWindowOf(connection)
  // One-time chart setup (1686) runs until the cursor has moved past the
  // connection moment: a freshly activated connection carries a seeded
  // cursor, so "no cursor" no longer identifies the first run.
  const firstRun = isBeforeFirstAdvance(view)
  // Where the cursor stood. What the run reads before it is a re-read: the
  // 24h overlap, or a first run's window before its feed start.
  const cursorMs = view.cursor ? Date.parse(view.cursor) : Number.NaN
  const startMs = Number.isFinite(cursorMs) ? cursorMs : connectionStartMs(view)
  // The run reads up to its own start, in Stripe's whole seconds: what is
  // created while it runs is the next run's, whose 24h overlap reads it.
  const untilSec = Math.floor(syncStartMs / 1000)
  // Under the nightly runner's shared deadline a connection also has a share
  // of its own, so one that cannot get through takes no more of the run than
  // that (FAIR_SHARE_MS). A manual run's deadline is all its own.
  const shareEndMs = deadlineMs !== undefined && options.fairShare ? syncStartMs + FAIR_SHARE_MS : undefined
  const stopAtMs = deadlineMs === undefined ? undefined : Math.min(deadlineMs, shareEndMs ?? deadlineMs)
  const managedPaymentsOf = managedPaymentsMarks(
    stripe, supabase, connection, withDeadlineBounds(requestOptions, stopAtMs), stopAtMs, log,
  )

  /** No run gets through: an error for us, and the message for the connection. */
  const tooLarge = (reason: string, details: Record<string, unknown>): never => {
    log.error(reason, { connectionId: connection.id, companyId: connection.company_id, ...details })
    throw new Error(STRIPE_HISTORY_TOO_LARGE_MESSAGE)
  }

  // Any Stripe call can find the connection severed: it is then marked
  // revoked, and the run ends with what it did. Other errors go on up.
  const endIfRevoked = async (err: unknown): Promise<StripeTransactionSyncSummary> => {
    if (!isRevokedConnectionError(err)) throw err
    await markConnectionRevokedUpstream(supabase, connection, log)
    summary.revoked = true
    return summary
  }

  let plan: FetchPlan | null
  try {
    const balanceLedger = await stripeBalanceLedger(supabase, connection.company_id)
    plan = await planFetch(supabase, connection, stripe, requestOptions, balanceLedger, log, stopAtMs)
  } catch (err) {
    return endIfRevoked(err)
  }
  if (plan === null) {
    summary.deadlineReached = true
    log.info('time budget exhausted before listing; the next run starts here', { connectionId: connection.id })
    return summary
  }

  /** Non-SEK balance transactions per currency, for the log. */
  const foreignByCurrency: Record<string, number> = {}
  /** Where this run starts reading (epoch seconds): a currency's open balance is read up to it. */
  const runFromSec = plan.gte
  /** A first run that reads the open balance at its feed start reads it in every currency. */
  const planOpensBalance = plan.opensBalance === true
  /** Currencies other than SEK whose open balance this run has read, or found nothing to read for. */
  const openedCurrencies = new Set<string>()
  // Earliest chunk with a row that failed to insert; the cursor never passes
  // it, as in the webshop order syncs.
  let failureFloorMs = Number.POSITIVE_INFINITY
  // Whether the balance's cash account is ensured this run. A first run moves no
  // cursor before that: the cursor passing the connection moment is what
  // ends the one-time chart setup, which only an imported row needs.
  let accountReady = false
  // Whether the run got past where its cursor stood, whatever a failed row let
  // the cursor record: a stop after that is a pause, never a failure. Not for
  // a first run before its first row: its cursor cannot move yet, so the next
  // run would do the same again.
  let progressed = false
  let feedStartRecorded = false

  /**
   * Records the start this first run read the open balance of, once its
   * cursor is past it, so the next run resumes from the cursor instead of
   * reading that balance again (cursorWindowOf). Best effort: without it the
   * next run reads it again, which the external_id dedup makes harmless.
   */
  const recordFeedStart = async (): Promise<void> => {
    if (feedStartRecorded) return
    feedStartRecorded = true
    const recorded = connection.balance_txn_feed_start ?? connection.connected_at
    if (recorded && Date.parse(recorded) === startMs) return
    const iso = new Date(startMs).toISOString()
    const { error } = await supabase
      .from('stripe_connections')
      .update({ balance_txn_feed_start: iso })
      .eq('id', connection.id)
    if (error) {
      log.warn('could not record the feed start; the next run reads its open balance again', {
        connectionId: connection.id,
        error: error.message,
      })
      return
    }
    connection.balance_txn_feed_start = iso
  }

  /**
   * Moves the cursor forward to `ms`, held below a failed row. Never back: a
   * first run's window before the connection moment leaves the seeded cursor
   * where it is, so a stopped first run reruns as a first run instead of
   * reading as a backfill to that earlier date.
   */
  const advanceTo = async (ms: number): Promise<void> => {
    if (firstRun && !accountReady) return
    if (ms > startMs) progressed = true
    if ((await advanceWatermark(supabase, connection, Math.min(ms, failureFloorMs))) && firstRun) {
      await recordFeedStart()
    }
  }

  /**
   * Imports one chunk's rows, each currency on the Stripe balance's account
   * in that currency: SEK on the balance's own, every other currency on its
   * own (stripeCurrencyCashAccount), counted as foreignCurrency. A currency
   * whose account cannot be had is left out and counted
   * (foreignCurrencyLeftOut): it never holds up the other currencies' rows.
   * False when the deadline came before its Managed Payments sales, or a
   * currency's open balance, were read: the cursor then stays before the
   * chunk, and the next run reads it again.
   */
  const ingestChunk = async (chunk: BalanceTxnLike[]): Promise<boolean> => {
    const marks = await managedPaymentsOf(chunk)
    if (marks === null) return false
    const byCurrency = new Map<string, BalanceTxnLike[]>()
    for (const txn of chunk) {
      const currency = txn.currency.toUpperCase()
      const group = byCurrency.get(currency)
      if (group) group.push(txn)
      else byCurrency.set(currency, [txn])
    }
    for (const [currency, txns] of byCurrency) {
      if (isLedgerCurrency({ currency })) {
        await ingestOnAccount(txns, marks, await stripeBalanceCashAccount(supabase, connection, false, log), chunk[0].created)
        continue
      }
      const account = await currencyAccount(currency, txns.length, chunk[0].created)
      if (!account) continue
      if (!(await openCurrencyBalance(currency, account))) return false
      foreignByCurrency[currency] = (foreignByCurrency[currency] ?? 0) + txns.length
      summary.foreignCurrency += txns.length
      await ingestOnAccount(txns, marks, account, chunk[0].created)
    }
    return true
  }

  /** Rows in a currency left out of this run, counted and told to us. */
  const leaveOut = (currency: string, count: number, reason: string): void => {
    summary.foreignCurrencyLeftOut += count
    log.error('stripe balance transactions in a currency left out of the feed', {
      connectionId: connection.id,
      companyId: connection.company_id,
      currency,
      count,
      reason,
      alert: true,
    })
  }

  /**
   * The balance account of a currency other than SEK, or null when its rows
   * are left out: Stripe states the currency's amounts in other units than
   * hundredths (stripeAmountsInHundredths), or the account could not be had
   * (no free number, a failed write). Read for each chunk, as the SEK account
   * is: it can be moved to another number while a run is under way.
   */
  const currencyAccount = async (
    currency: string,
    count: number,
    chunkStartSec: number,
  ): Promise<{ id: string; ledger: string } | null> => {
    if (!stripeAmountsInHundredths(currency)) {
      leaveOut(currency, count, 'amounts are not in hundredths of the currency')
      return null
    }
    try {
      return await stripeCurrencyCashAccount(supabase, connection, currency, log)
    } catch (err) {
      leaveOut(currency, count, err instanceof Error ? err.message : String(err))
      // A failed read or write is passing: the cursor stays before this chunk
      // so the next run reads these rows again (re-reads are deduplicated).
      if (!(err instanceof NoFreeCurrencyAccountError)) {
        failureFloorMs = Math.min(failureFloorMs, chunkStartSec * 1000 - 1000)
      }
      return null
    }
  }

  /**
   * The open balance of a currency other than SEK, read once, when its
   * account holds no rows yet: the money in that currency still on the Stripe
   * balance where this run starts reading (made payable after the currency's
   * last payout before it), the way a first run reads it at its feed start
   * (planFetch). A currency that first shows up on a connection already
   * syncing would otherwise start its account at zero, and its next payout
   * would carry out money the account never had. Not when the books already
   * carry a balance on the account's number, as for SEK. True when done or
   * nothing to do; false when the deadline came first. Rows it reads are
   * behind the cursor and do not move it.
   */
  const openCurrencyBalance = async (currency: string, account: { id: string; ledger: string }): Promise<boolean> => {
    if (planOpensBalance || openedCurrencies.has(currency)) return true
    const { data: held, error: heldError } = await supabase
      .from('transactions')
      .select('id')
      .eq('company_id', connection.company_id)
      .eq('cash_account_id', account.id)
      .limit(1)
    if (heldError) throw new Error(`stripe ${currency} balance rows unreadable: ${heldError.message}`)
    if ((held ?? []).length > 0) {
      openedCurrencies.add(currency)
      return true
    }
    let ledgerBalance: number | null
    try {
      ledgerBalance = await accountBalanceThrough(supabase, connection.company_id, account.ledger, addDaysIso(isoDate(runFromSec), -1))
    } catch (err) {
      // Unreadable: as for SEK (planFetch), the books are taken to carry it.
      log.warn('ledger balance unreadable; the currency balance is not read in', {
        connectionId: connection.id,
        currency,
        error: err instanceof Error ? err.message : String(err),
      })
      ledgerBalance = null
    }
    if (ledgerBalance === null || ledgerBalance !== 0) {
      openedCurrencies.add(currency)
      return true
    }
    if (stopAtMs !== undefined && Date.now() >= stopAtMs) return false
    const lastPayout = await lastPayoutPerCurrency(stripe, withDeadlineBounds(requestOptions, stopAtMs), runFromSec)
    const sweptAt = lastPayout.get(currency.toLowerCase())
    const listFromSec = sweptAt !== undefined ? sweptAt - MAX_PAYOUT_DELAY_SECONDS : runFromSec - NO_PAYOUT_LOOKBACK_SECONDS
    const gte = toSeconds(Math.max(listFromSec * 1000, await firstBookableMs(supabase, connection.company_id)))
    if (gte < runFromSec) {
      const listing = await listWindow(
        stripe,
        { gte, lt: runFromSec },
        (txn) =>
          txn.currency.toUpperCase() === currency
          && txn.type !== 'payout'
          && (sweptAt === undefined || (txn.available_on ?? txn.created) > sweptAt),
        requestOptions,
        stopAtMs,
        WHOLE_WINDOW_PAGE_CAP,
      )
      if (listing.cut) return false
      if (listing.overflow) {
        log.error('stripe open balance in a currency too large to read; its account starts where the run reads', {
          connectionId: connection.id,
          companyId: connection.company_id,
          currency,
          listed: listing.listed,
        })
      } else if (listing.kept.length > 0) {
        const marks = await managedPaymentsOf(listing.kept)
        if (marks === null) return false
        summary.fetched += listing.kept.length
        foreignByCurrency[currency] = (foreignByCurrency[currency] ?? 0) + listing.kept.length
        summary.foreignCurrency += listing.kept.length
        await ingestOnAccount(listing.kept, marks, account, null)
      }
    }
    openedCurrencies.add(currency)
    return true
  }

  /**
   * One currency's rows on its balance account. `holdBelowSec`: a failed row
   * holds the cursor below it (null for rows behind the cursor already).
   */
  const ingestOnAccount = async (
    txns: BalanceTxnLike[],
    marks: ManagedPaymentsMarks,
    balance: { id: string; ledger: string },
    holdBelowSec: number | null,
  ): Promise<void> => {
    const rows = txns.flatMap((txn) =>
      mapBalanceTransaction(connection.stripe_account_id!, txn, {
        managedPayments: marks.managed.has(txn.id),
        keepFeeWhole: marks.wholeFee.has(txn.id),
      }),
    )
    // Auto-categorization is skipped on purpose: booking Stripe money is a
    // human decision in the inbox, like any bank feed. Invoice matching still
    // runs (suggestions only).
    //
    // stableExternalIds: the ids embed Stripe's balance-transaction id, which
    // names one booking for good. Two refunds of the same amount on the same
    // day share a title ("Stripe-återbetalning"); when they land in different
    // ingest calls (a chunk boundary, a later run), the second must not be
    // dropped as a copy of the first.
    //
    // The account is read for each chunk, not once a run: it can be moved to
    // another number while a run is under way (the panel's "Synka nu" and its
    // account choice sit side by side). Ingest refuses the chunk when the
    // number no longer names the account read here, so no row binds to no
    // account: the run stops, its cursor stays, and the next run reads the
    // chunk again on the account's new number.
    if (rows.length === 0) return
    const result = await ingestTransactions(
      supabase,
      connection.company_id,
      connection.user_id,
      rows,
      {
        settlementAccount: balance.ledger,
        settlementCashAccountId: balance.id,
        skipAutoCategorization: true,
        stableExternalIds: true,
      },
    )
    summary.imported += result.imported
    summary.duplicates += result.duplicates
    summary.errors += result.errors
    if (result.errors > 0) {
      // A failed insert is counted, not stored. Hold the cursor below this
      // chunk so the next run lists it again and retries the row (the stored
      // ones are external_id duplicates there); moving on would leave a row
      // that fails two runs in a row outside the 24h overlap for good. The
      // cron runner reports the count as an error (lib/webshop-orders/order-cron).
      if (holdBelowSec !== null) failureFloorMs = Math.min(failureFloorMs, holdBelowSec * 1000 - 1000)
      log.warn('balance-transaction rows not imported; cursor held below them', {
        connectionId: connection.id,
        errors: result.errors,
        code: result.first_error?.code ?? null,
        reason: result.first_error?.message ?? null,
      })
    }
  }

  /** Ingests one window's transactions, oldest first; false when the deadline stopped it. */
  const ingestWindow = async (txns: BalanceTxnLike[]): Promise<boolean> => {
    if (txns.length === 0) return true
    if (!accountReady) {
      await stripeBalanceCashAccount(supabase, connection, firstRun, log)
      accountReady = true
    }
    summary.fetched += txns.length
    for (const chunk of chunked(txns, INGEST_CHUNK_SIZE)) {
      if (stopAtMs !== undefined && Date.now() >= stopAtMs) return false
      if (!(await ingestChunk(chunk))) return false
      // Persist the cursor after each chunk so a crash or deadline stop
      // resumes from the last fully-processed chunk (the 24h overlap absorbs
      // the rest), capped by the failure floor.
      await advanceTo(chunk[chunk.length - 1].created * 1000)
    }
    return true
  }

  /**
   * After a later run's pause that moved the cursor less than a day, a feed
   * synced once a night falls further behind: a warning past BEHIND_WARN_MS,
   * and an error on the run that takes it past BEHIND_ERROR_MS. Where the
   * cursor stood when the row was last written (its previous run, updated_at)
   * tells that run apart, so the error comes once, not every night; that
   * write came up to one run budget after the previous run measured its own
   * lag, hence the slack. Not on a first run: a backfill pausing on its way
   * catches up on the later runs.
   */
  const reportBehind = (): void => {
    if (firstRun) return
    const cursorAfterMs = Date.parse(connection.last_balance_txn_synced_at ?? '')
    if (!Number.isFinite(cursorAfterMs) || cursorAfterMs - startMs >= 24 * 3_600_000) return
    const behindMs = syncStartMs - cursorAfterMs
    if (behindMs <= BEHIND_WARN_MS) return
    const lastWrittenMs = Date.parse(connection.updated_at)
    const behindBeforeMs = Number.isFinite(lastWrittenMs) ? lastWrittenMs - startMs - TIME_BUDGET_MS : 0
    const details = {
      connectionId: connection.id,
      companyId: connection.company_id,
      behindHours: Math.round(behindMs / 3_600_000),
    }
    if (behindMs > BEHIND_ERROR_MS && behindBeforeMs <= BEHIND_ERROR_MS) {
      log.error('stripe balance-transaction feed has fallen more than a week behind', details)
    } else {
      log.warn('stripe balance-transaction feed is falling behind', details)
    }
  }

  // What lies before where the cursor stands is read as one window: a later
  // run's 24h overlap, or a first run's open balance at its feed start.
  const wholeUntil = plan.wholeUntil
  let from = plan.gte
  let span = FIRST_WINDOW_SECONDS
  // After a window too full to list: the oldest second its listed part
  // reached. The windows before it end there, and that second is then read on
  // its own, whole, since it can hold more than a window does.
  let barrier: number | null = null
  /** Rows of this run's finished windows from where the cursor stood (MAX_TXNS_PER_RUN). */
  let fresh = 0
  let windows = 0
  let stop: 'deadline' | 'bound' | null = null
  // Any Stripe call in the loop (a listing, a Managed Payments read) can find
  // the connection severed: the run then ends as endIfRevoked says.
  try {
    while (from < untilSec) {
      const whole = from < wholeUntil
      const second = !whole && barrier === from
      if (!whole && !second && fresh + MAX_TXNS_PER_WINDOW > MAX_TXNS_PER_RUN) {
        stop = 'bound'
        break
      }
      const lt = whole
        ? Math.min(wholeUntil, untilSec)
        : second
          ? from + 1
          : Math.min(from + span, barrier ?? untilSec, untilSec)
      const unsplittable = whole || lt - from === 1
      const listing = await listWindow(
        stripe, { gte: from, lt }, plan.keep, requestOptions, stopAtMs,
        unsplittable ? WHOLE_WINDOW_PAGE_CAP : WINDOW_PAGE_CAP,
      )
      if (listing.cut) {
        stop = 'deadline'
        break
      }
      if (listing.overflow) {
        if (whole && !firstRun) {
          // A later run's 24h overlap with more than one window holds is only a
          // re-read of what the cursor has passed: its listed, newest part goes
          // in, as main took it, its older part is skipped, and the run goes on
          // from the cursor.
          log.warn('stripe balance-transaction overlap too large to re-read whole; its older part is skipped', {
            connectionId: connection.id,
            skippedBefore: new Date((listing.oldest ?? from) * 1000).toISOString(),
          })
          windows += 1
          if (!(await ingestWindow(listing.kept))) {
            stop = 'deadline'
            break
          }
          from = lt
          continue
        }
        if (unsplittable) {
          tooLarge('stripe balance-transaction window that cannot be split holds more than one run reads', {
            from: new Date(from * 1000).toISOString(),
            to: new Date(lt * 1000).toISOString(),
            listed: listing.listed,
          })
        }
        // Stripe lists newest first, so the listed part is the window's newest,
        // from its oldest second on. The next window ends at that second, and
        // is half as long as the listed part took; a shorter guess than needed
        // grows back by doubling.
        const oldest = listing.oldest ?? from
        barrier = oldest
        span = Math.max(1, Math.floor((lt - oldest) / 2))
        continue
      }
      windows += 1
      if (!whole) fresh += listing.kept.filter((txn) => txn.created * 1000 >= startMs).length
      if (!(await ingestWindow(listing.kept))) {
        stop = 'deadline'
        break
      }
      // Listed to its end and ingested: the cursor moves to the window's end,
      // even when its last transaction is days older.
      await advanceTo(lt * 1000)
      if (second) barrier = null
      else if (!whole && listing.listed < MAX_TXNS_PER_WINDOW / 2) span *= 2
      from = lt
    }
  } catch (err) {
    return endIfRevoked(err)
  }

  if (stop === 'deadline') {
    // The time this connection had ran out, and it got nowhere: it fits no
    // run, and a pause would hand it the front of every night's run. Under
    // the nightly runner that time is its share; when the run's end came
    // first, it started late and the next night gives it the whole share. A
    // manual run's deadline is all its own.
    const ownTimeOver = shareEndMs === undefined || (shareEndMs < deadlineMs! && Date.now() >= shareEndMs)
    if (!progressed && ownTimeOver) {
      tooLarge('stripe balance-transaction sync does not fit its share of the run', {
        from: new Date(from * 1000).toISOString(),
        windows,
        shareMs: shareEndMs === undefined ? deadlineMs! - syncStartMs : FAIR_SHARE_MS,
      })
    }
    summary.deadlineReached = true
    log.info('time budget exhausted; the next run goes on from the cursor', {
      connectionId: connection.id,
      from: new Date(from * 1000).toISOString(),
      progressed,
    })
    if (progressed) reportBehind()
  } else if (stop === 'bound') {
    summary.deadlineReached = true
    log.info('balance-transaction run bound reached; the next run goes on from the cursor', {
      connectionId: connection.id,
      fresh,
    })
    reportBehind()
  } else {
    // Read through to the run start, also when there was nothing to read: a
    // quiet account leaves the front of the cron's oldest-cursor-first order.
    await advanceTo(untilSec * 1000)
  }

  if (summary.foreignCurrency > 0) {
    log.info('non-SEK balance transactions imported on their currency balance accounts', {
      connectionId: connection.id,
      currencies: foreignByCurrency,
    })
  }

  log.info('stripe balance-transaction sync done', {
    connectionId: connection.id,
    windows,
    ...summary,
  })
  return summary
}
