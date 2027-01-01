import { isKronorCurrency, sekOfForeign } from '@/lib/bookkeeping/currency-utils'
import { invoiceNumberOf } from '@/lib/bookkeeping/invoice-number'
import { OWED_INVOICE_STATUSES } from '@/lib/bookkeeping/matchable-statuses'
import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { ID_READ_CHUNK } from '@/lib/supabase/read-in-slices'
import { chunk } from '@/lib/utils'
import { fetchExchangeRate } from '@/lib/currency/riksbanken'
import { fxDifferenceLine } from '@/lib/bookkeeping/ore-rounding'
import {
  assessForeignCashAccounts,
  revalueCashAccounts,
  type ExcludedCashAccount,
  type ForeignCashAccountBalance,
} from '@/lib/bookkeeping/cash-account-revaluation'
import { roundOre } from '@/lib/money'
import { postingEvidence, yearEndStornoBusinessEvent } from '@/lib/core/bookkeeping/year-end-business-events'
import type { LinkBasisColumns } from '@/lib/links/link-basis'
import { linkBasisColumns } from '@/lib/links/stamp'
import { mappingVersion } from '@/lib/posting/mapping-version'
import { postingPort } from '@/lib/posting/port'
import type { BusinessEventDraft } from '@/lib/posting/types'
import {
  fetchPaymentsAsOf,
  outstandingAsOf,
  type PaymentsAsOf,
} from '@/lib/reports/reskontra-payments'
import {
  BookkeepingDatabaseError,
  CannotReverseNonPostedError,
  CURRENCY_REVALUATION_ALREADY_EXISTS,
  CurrencyRevaluationAlreadyExistsError,
  EntryAlreadyReversedError,
  MonthlyRevaluationHalfStandsError,
  RevaluationDayNotOverError,
} from '@/lib/bookkeeping/errors'
import { voucherStornoBusinessEvent } from '@/lib/bookkeeping/ledger-business-events'
import type {
  Currency,
  Invoice,
  SupplierInvoice,
  RevaluationItem,
  CurrencyRevaluationPreview,
  CurrencyRevaluationResult,
  CreateJournalEntryLineInput,
  JournalEntry,
} from '@/types'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { requireAccountingMethod } from '@/lib/company/accounting-method'
import { addDaysIso, hasEnded, todayIsoStockholm } from '@/lib/dates/iso'

export const FX_CLOSING_RATE_UNAVAILABLE = 'FX_CLOSING_RATE_UNAVAILABLE' as const

/** A currency whose balansdagen rate could not be established. */
export interface MissingClosingRate {
  currency: Currency
  date: string
}

/**
 * Raised when the revaluation would have to invent a closing rate.
 *
 * The balansdagen valuation of monetary items (ÅRL 4 kap. 13 §) posts a real
 * verifikat to 3960/7960, so the rate behind it must be a real Riksbanken
 * observation. `code` is in the structured-error registry, so REST routes and
 * MCP tools translate it without any per-caller handling.
 */
export class ClosingRateUnavailableError extends Error {
  readonly code = FX_CLOSING_RATE_UNAVAILABLE
  constructor(public readonly missingRates: MissingClosingRate[]) {
    super(
      `No Riksbanken exchange rate available for ${missingRates
        .map((m) => `${m.currency} on ${m.date}`)
        .join(', ')}: currency revaluation refused rather than posted from an estimated rate.`
    )
    this.name = 'ClosingRateUnavailableError'
  }
}

/** An open foreign-currency row that carries no exchange rate at all. */
export interface UnconvertedFxItem {
  type: 'receivable' | 'payable'
  source_id: string
  reference: string
  currency: Currency
  amount_in_currency: number
}

/**
 * Preview plus the two exclusion channels a caller must be able to show:
 * rows that carry no original rate, and currencies with no closing rate.
 * Same shape of contract as `unconverted_fx_count` on the reskontra reports.
 */
export interface CurrencyRevaluationPreviewWithExclusions extends CurrencyRevaluationPreview {
  /**
   * Open foreign-currency rows excluded because they have no `exchange_rate`
   * on file. They cannot be revalued (there is no original SEK value to
   * compare against) and they are usually the largest unmeasured exposure, so
   * they are counted and returned instead of silently dropped.
   */
  unconvertedFx: UnconvertedFxItem[]
  unconvertedFxCount: number
  /**
   * Currencies with no Riksbanken rate of the closing date: none at all, or
   * only an earlier day's while the closing date's own is still to come.
   */
  missingClosingRates: MissingClosingRate[]
  /**
   * Foreign-currency cash accounts holding a balance that the valuation
   * leaves out: not avstämda through balansdagen, or with no readable balance
   * in their currency (lib/bookkeeping/cash-account-revaluation.ts). Valuing
   * them would book missing bookkeeping as a kursdifferens.
   */
  excludedCashAccounts: ExcludedCashAccount[]
}

export interface CurrencyRevaluationResultWithExclusions extends CurrencyRevaluationResult {
  preview: CurrencyRevaluationPreviewWithExclusions
}

/** A stored rate is usable only when present and strictly positive. */
function hasUsableRate(rate: number | null | undefined): boolean {
  return rate != null && Number(rate) > 0
}

/**
 * Which invoice rows can carry balance-sheet FX exposure for this company.
 *
 * ÅRL 4 kap. 13 § revalues MONETARY ITEMS ON THE BALANCE SHEET, and an invoice
 * row only puts anything on 1510/2440 once its registration is booked. Under
 * #967 "Registrera men bokför inte" (and under kontantmetoden) a registered
 * invoice can sit in the reskontra with nothing on the balance sheet at all;
 * revaluing those fabricated a write-down of an account standing at zero.
 *
 * NOT keyed on accounting_method: kontantmetoden companies must still book
 * their outstanding fordringar/skulder at balansdagen (BFL 5 kap 2 § 3 st), and
 * those year-end-converted rows are genuine FX exposure that has to be valued.
 * The predicate is therefore per row ("is this one booked?"), never per company
 * ("does this company use the cash method?"):
 * - 'booked_only': only rows carrying a registration entry are on the balance
 *   sheet (kontantmetoden, or faktureringsmetoden with defer_invoice_booking)
 * - 'all': inline booking at issue, the historical default. Every open row is
 *   booked, including legacy/SIE-imported rows that predate the entry links,
 *   so requiring a link there would silently drop real exposure.
 */
export type FxExposureScope = 'all' | 'booked_only'

export function fxExposureScope(
  settings:
    | { accounting_method?: string | null; defer_invoice_booking?: boolean | null }
    | null
    | undefined
): FxExposureScope {
  // No settings row: historical default (accrual, book at issue).
  if (!settings) return 'all'
  if ((settings.accounting_method || 'accrual') !== 'accrual') return 'booked_only'
  return settings.defer_invoice_booking ? 'booked_only' : 'all'
}

/**
 * Never throws: `previewCurrencyRevaluation` is the read-only surface and the
 * year-end preview must still render (same contract as the missing-rate path).
 * A settings row that cannot be read falls back to the historical default,
 * which is also what a missing row means.
 */
export async function fetchFxExposureScope(
  supabase: SupabaseClient,
  companyId: string
): Promise<FxExposureScope> {
  const { data, error } = await supabase
    .from('company_settings')
    .select('accounting_method, defer_invoice_booking')
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) return 'all'
  return fxExposureScope(data)
}

/**
 * The exposure scope for the posting path. Unlike the preview's read above it
 * fails closed (accounted#58): with the settings unreadable or missing, 'all'
 * would revalue a kontantmetod or deferring company's unbooked rows and post
 * a write-down of an account standing at zero.
 */
export async function requireFxExposureScope(
  supabase: SupabaseClient,
  companyId: string
): Promise<FxExposureScope> {
  const read = await supabase
    .from('company_settings')
    .select('accounting_method, defer_invoice_booking')
    .eq('company_id', companyId)
    .maybeSingle()
  requireAccountingMethod(read)
  return fxExposureScope(read.data as Parameters<typeof fxExposureScope>[0])
}

/**
 * Fetch open foreign-currency receivables (invoices).
 * Returns invoices with status 'sent', 'overdue' or 'partially_paid' and
 * non-SEK currency, INCLUDING ones with no `exchange_rate`: filtering those
 * out in SQL hid the largest unmeasured FX exposure from the caller. The
 * caller partitions them and reports the excluded rows.
 *
 * 'partially_paid' belongs in the list: payment-sync moves a customer invoice
 * to that status on a partial settlement, and its unpaid remainder is still a
 * monetary item that ÅRL 4 kap. 13 § values at balansdagen. Omitting it made
 * partially paid foreign receivables entirely invisible to the revaluation
 * (the payables side has always included it).
 *
 * When `asOfDate` is given the population is measured AS OF that date, not as
 * of now. Two independent adjustments:
 * - the date ceiling (`invoice_date <= asOfDate`) is UNCONDITIONAL: an invoice
 *   issued after the balансdagen was not on the balance sheet being valued,
 *   whether or not that date happens to be in the past. Post-dated invoices
 *   make this reachable for a current period too.
 * - the status widening to 'paid' applies only to a historical date, where an
 *   invoice settled since (in March, say) was still open on 31 December. For
 *   today or the future the stored open state IS the as-of state.
 * The caller recomputes each row's outstanding from the payment history (see
 * previewCurrencyRevaluation). Same reconstruction contract as
 * countOpenFxItemsAtBalansdagen in year-end-service and the reskontra reports.
 */
export async function getOpenForeignCurrencyReceivables(
  supabase: SupabaseClient,
  companyId: string,
  asOfDate?: string
): Promise<Invoice[]> {
  const historical = asOfDate != null && asOfDate < todayIsoStockholm()
  try {
    // Paginated with a stable id order so a company with >1000 open FX invoices
    // is fully revalued rather than silently truncated at 1000 rows.
    return await fetchAllRows<Invoice>(({ from, to }) => {
      const base = supabase
        .from('invoices')
        .select('*')
        .eq('company_id', companyId)
        // Proformas, delivery notes and quotes are never receivables: they
        // sit on no 1510 balance, so there is nothing to revalue.
        .eq('document_type', 'invoice')
        .neq('currency', 'SEK')
        .in(
          'status',
          historical
            ? [...OWED_INVOICE_STATUSES, 'paid']
            : OWED_INVOICE_STATUSES
        )
      const scoped = asOfDate != null ? base.lte('invoice_date', asOfDate) : base
      return scoped.order('id', { ascending: true }).range(from, to)
    }, { dedupeBy: (i) => i.id })
  } catch (err) {
    throw new BookkeepingDatabaseError(
      'fetch_currency_receivables',
      err instanceof Error ? err.message : 'fetch failed'
    )
  }
}

/**
 * Fetch open foreign-currency payables (supplier invoices).
 * Returns supplier invoices with open statuses and non-SEK currency,
 * INCLUDING ones with no `exchange_rate` (see the receivables note above).
 * Uses remaining_amount for partial payments.
 *
 * `asOfDate` behaves as on the receivables side: the date ceiling is
 * unconditional, the widening to 'paid' applies only to a historical date.
 */
export async function getOpenForeignCurrencyPayables(
  supabase: SupabaseClient,
  companyId: string,
  asOfDate?: string
): Promise<SupplierInvoice[]> {
  const historical = asOfDate != null && asOfDate < todayIsoStockholm()
  try {
    // Paginated with a stable id order so a company with >1000 open FX payables
    // is fully revalued rather than silently truncated at 1000 rows.
    return await fetchAllRows<SupplierInvoice>(({ from, to }) => {
      const base = supabase
        .from('supplier_invoices')
        .select('*')
        .eq('company_id', companyId)
        .neq('currency', 'SEK')
        .in(
          'status',
          historical
            ? ['registered', 'approved', 'overdue', 'partially_paid', 'paid']
            : ['registered', 'approved', 'overdue', 'partially_paid']
        )
      const scoped = asOfDate != null ? base.lte('invoice_date', asOfDate) : base
      return scoped.order('id', { ascending: true }).range(from, to)
    }, { dedupeBy: (i) => i.id })
  } catch (err) {
    throw new BookkeepingDatabaseError(
      'fetch_currency_payables',
      err instanceof Error ? err.message : 'fetch failed'
    )
  }
}

/**
 * Preview currency revaluation without persisting.
 * Computes per-item differences and aggregated journal lines.
 *
 * Receivables (1510):
 *   closing > original → gain: Debit 1510, Credit 3960
 *   closing < original → loss: Credit 1510, Debit 7960
 *
 * Payables (2440):
 *   closing > original → loss (liability grew): Debit 7960, Credit 2440
 *   closing < original → gain (liability shrank): Debit 2440, Credit 3960
 *
 * Never throws on a missing rate: this is the read-only surface, and the
 * year-end preview must still render. Both exclusion channels come back on
 * the result (`unconvertedFx*`, `missingClosingRates`) so the caller can show
 * them. `executeCurrencyRevaluation` is what refuses to post.
 */
export async function previewCurrencyRevaluation(
  supabase: SupabaseClient,
  companyId: string,
  closingDate: string,
  options: {
    /** The posting path's fail-closed scope; the preview reads its own otherwise. */
    scope?: FxExposureScope
    /**
     * Value the foreign-currency cash accounts too (19xx against 8331/8336).
     * The balansdag valuation does; the monthly one (an option for monthly
     * reports at current rates) values the invoices only, as it always has.
     */
    cashAccounts?: boolean
  } = {}
): Promise<CurrencyRevaluationPreviewWithExclusions> {
  const emptyPreview: CurrencyRevaluationPreviewWithExclusions = {
    items: [],
    lines: [],
    closingRates: {},
    totalGain: 0,
    totalLoss: 0,
    netEffect: 0,
    unconvertedFx: [],
    unconvertedFxCount: 0,
    missingClosingRates: [],
    excludedCashAccounts: [],
  }

  const scope = options.scope ?? (await fetchFxExposureScope(supabase, companyId))

  const [receivables, payables, cashAccounts] = await Promise.all([
    getOpenForeignCurrencyReceivables(supabase, companyId, closingDate),
    getOpenForeignCurrencyPayables(supabase, companyId, closingDate),
    options.cashAccounts === false
      ? { revaluable: [] as ForeignCashAccountBalance[], excluded: [] as ExcludedCashAccount[] }
      : assessForeignCashAccounts(supabase, companyId, closingDate),
  ])
  const excludedCashAccounts = cashAccounts.excluded

  // For a historical balansdagen the live status/paid_amount columns describe
  // today, not the balance sheet being valued: reconstruct each row's
  // outstanding from the payment history, the same walk-back the reskontra
  // reports and countOpenFxItemsAtBalansdagen use.
  const isHistorical = closingDate < todayIsoStockholm()
  const [receivablePayments, payablePayments]: [PaymentsAsOf | null, PaymentsAsOf | null] =
    await Promise.all([
      isHistorical && receivables.length > 0
        ? fetchPaymentsAsOf(supabase, 'invoice_payments', 'invoice_id', companyId, closingDate)
        : null,
      isHistorical && payables.length > 0
        ? fetchPaymentsAsOf(
            supabase,
            'supplier_invoice_payments',
            'supplier_invoice_id',
            companyId,
            closingDate
          )
        : null,
    ])

  // Partition into rows we can revalue and rows with no original rate, and
  // collect the distinct currencies of the revaluable rows.
  const currencies = new Set<Currency>()
  const unconvertedFx: UnconvertedFxItem[] = []
  const revaluableReceivables: Array<{ inv: Invoice; outstanding: number }> = []
  const revaluablePayables: Array<{ si: SupplierInvoice; outstanding: number }> = []

  for (const inv of receivables) {
    // Deferred booking: an unbooked registration is not on 1510, so it is not
    // a monetary item to revalue (nor unmeasured exposure to report).
    if (scope === 'booked_only' && !inv.journal_entry_id) continue
    // Only the OUTSTANDING amount is a monetary item at balansdagen: the paid
    // part has already been settled at its own realized rate. Kundreskontran
    // derives outstanding from total - paid_amount (see year-end-service),
    // so the same definition is used here, öre-rounded.
    const total = Number(inv.total) || 0
    const live = roundOre(total - (Number(inv.paid_amount) || 0))
    const outstanding = receivablePayments
      ? outstandingAsOf(inv, total, live, receivablePayments, closingDate)
      : live
    // Nothing outstanding on balansdagen: nothing to revalue, no exposure.
    if (outstanding <= 0) continue
    if (!hasUsableRate(inv.exchange_rate)) {
      unconvertedFx.push({
        type: 'receivable',
        source_id: inv.id,
        reference: invoiceNumberOf(inv) ?? '',
        currency: inv.currency,
        amount_in_currency: outstanding,
      })
      continue
    }
    currencies.add(inv.currency)
    revaluableReceivables.push({ inv, outstanding })
  }

  for (const si of payables) {
    // See the receivables note: unbooked registrations carry no 2440 balance.
    if (scope === 'booked_only' && !si.registration_journal_entry_id) continue
    const total = Number(si.total) || 0
    const live = Number(si.remaining_amount) || 0
    const outstanding = payablePayments
      ? outstandingAsOf(si, total, live, payablePayments, closingDate)
      : live
    // Nothing outstanding on balansdagen: nothing to revalue, no exposure.
    if (outstanding <= 0) continue
    if (!hasUsableRate(si.exchange_rate)) {
      unconvertedFx.push({
        type: 'payable',
        source_id: si.id,
        reference: si.supplier_invoice_number ?? '',
        currency: si.currency as Currency,
        amount_in_currency: outstanding,
      })
      continue
    }
    currencies.add(si.currency as Currency)
    revaluablePayables.push({ si, outstanding })
  }

  for (const account of cashAccounts.revaluable) currencies.add(account.currency)

  if (currencies.size === 0) {
    return { ...emptyPreview, unconvertedFx, unconvertedFxCount: unconvertedFx.length, excludedCashAccounts }
  }

  // Fetch closing rates one currency at a time through fetchExchangeRate: it
  // is the documented booking path and returns null rather than a made-up
  // rate, which matters because this function's output is posted to
  // 3960/7960 and 8331/8336. Passing `supabase` uses the shared exchange_rates cache, so a
  // balansdagen rate stays reproducible.
  const currencyList = Array.from(currencies)
  const fetched = await Promise.all(
    currencyList.map((currency) => fetchExchangeRate(currency, new Date(closingDate), supabase))
  )

  const rateMap = new Map<Currency, number>()
  const missingClosingRates: MissingClosingRate[] = []
  for (let i = 0; i < currencyList.length; i++) {
    const observed = fetched[i]
    // A provisional rate is another day's, never the closing date's.
    if (observed && !observed.provisional && Number.isFinite(observed.rate) && observed.rate > 0) {
      rateMap.set(currencyList[i], observed.rate)
    } else {
      missingClosingRates.push({ currency: currencyList[i], date: closingDate })
    }
  }

  const closingRates: Record<string, number> = {}
  for (const [currency, rate] of rateMap) {
    closingRates[currency] = rate
  }

  const items: RevaluationItem[] = []

  // Process receivables (use the outstanding amount for partial payments,
  // mirroring the payables' remaining_amount below)
  for (const { inv, outstanding } of revaluableReceivables) {
    const closingRate = rateMap.get(inv.currency)
    if (!closingRate || !inv.exchange_rate) continue

    const amountInCurrency = outstanding
    const originalSek = sekOfForeign(amountInCurrency, inv.exchange_rate)
    const closingSek = sekOfForeign(amountInCurrency, closingRate)
    const difference = roundOre(closingSek - originalSek)

    if (Math.abs(difference) < 0.01) continue

    items.push({
      type: 'receivable',
      source_id: inv.id,
      reference: invoiceNumberOf(inv) ?? '',
      currency: inv.currency,
      amount_in_currency: amountInCurrency,
      original_rate: inv.exchange_rate,
      closing_rate: closingRate,
      original_sek: originalSek,
      closing_sek: closingSek,
      difference_sek: difference,
    })
  }

  // Process payables (outstanding as of balansdagen, mirroring receivables)
  for (const { si, outstanding } of revaluablePayables) {
    const closingRate = rateMap.get(si.currency as Currency)
    if (!closingRate || !si.exchange_rate) continue

    const amountInCurrency = outstanding

    const originalSek = sekOfForeign(amountInCurrency, si.exchange_rate)
    const closingSek = sekOfForeign(amountInCurrency, closingRate)
    const difference = roundOre(closingSek - originalSek)

    if (Math.abs(difference) < 0.01) continue

    items.push({
      type: 'payable',
      source_id: si.id,
      reference: si.supplier_invoice_number ?? '',
      currency: si.currency as Currency,
      amount_in_currency: amountInCurrency,
      original_rate: si.exchange_rate,
      closing_rate: closingRate,
      original_sek: originalSek,
      closing_sek: closingSek,
      difference_sek: difference,
    })
  }

  // Build aggregated journal lines
  let debit1510 = 0 // Receivable gain (revalue up)
  let credit1510 = 0 // Receivable loss (revalue down)
  let debit2440 = 0 // Payable gain (liability shrank)
  let credit2440 = 0 // Payable loss (liability grew)
  let credit3960 = 0 // Gains
  let debit7960 = 0 // Losses

  for (const item of items) {
    if (item.type === 'receivable') {
      if (item.difference_sek > 0) {
        // Closing > original → gain: Debit 1510, Credit 3960
        debit1510 += item.difference_sek
        credit3960 += item.difference_sek
      } else {
        // Closing < original → loss: Credit 1510, Debit 7960
        credit1510 += Math.abs(item.difference_sek)
        debit7960 += Math.abs(item.difference_sek)
      }
    } else {
      // Payable
      if (item.difference_sek > 0) {
        // Closing > original → loss (liability grew): Debit 7960, Credit 2440
        debit7960 += item.difference_sek
        credit2440 += item.difference_sek
      } else {
        // Closing < original → gain (liability shrank): Debit 2440, Credit 3960
        debit2440 += Math.abs(item.difference_sek)
        credit3960 += Math.abs(item.difference_sek)
      }
    }
  }

  const lines: CreateJournalEntryLineInput[] = []

  if (debit1510 > 0) {
    lines.push({
      account_number: '1510',
      debit_amount: roundOre(debit1510),
      credit_amount: 0,
      line_description: 'Omvärdering kundfordringar: orealiserad kursvinst',
    })
  }
  if (credit1510 > 0) {
    lines.push({
      account_number: '1510',
      debit_amount: 0,
      credit_amount: roundOre(credit1510),
      line_description: 'Omvärdering kundfordringar: orealiserad kursförlust',
    })
  }
  if (debit2440 > 0) {
    lines.push({
      account_number: '2440',
      debit_amount: roundOre(debit2440),
      credit_amount: 0,
      line_description: 'Omvärdering leverantörsskulder: orealiserad kursvinst',
    })
  }
  if (credit2440 > 0) {
    lines.push({
      account_number: '2440',
      debit_amount: 0,
      credit_amount: roundOre(credit2440),
      line_description: 'Omvärdering leverantörsskulder: orealiserad kursförlust',
    })
  }
  const unrealised = { gain: 'Orealiserade valutakursvinster', loss: 'Orealiserade valutakursförluster' }
  if (credit3960 > 0) lines.push(fxDifferenceLine(credit3960, unrealised))
  if (debit7960 > 0) lines.push(fxDifferenceLine(-debit7960, unrealised))

  // The valutakonton, a financial item: their 19xx lines and 8331/8336 follow
  // the invoices' in the same verifikat.
  const cash = revalueCashAccounts(cashAccounts.revaluable, rateMap)
  items.push(...cash.items)
  lines.push(...cash.lines)

  // Gain and loss on the result, 3960/7960 and 8331/8336 together.
  const totalGain = roundOre(credit3960 + cash.gain)
  const totalLoss = roundOre(debit7960 + cash.loss)
  const netEffect = roundOre(totalGain - totalLoss)

  return {
    items,
    lines,
    closingRates,
    totalGain,
    totalLoss,
    netEffect,
    unconvertedFx,
    unconvertedFxCount: unconvertedFx.length,
    missingClosingRates,
    excludedCashAccounts,
  }
}

/**
 * The business event of a balansdagen revaluation (kind
 * ledger.currency_revaluation), for the posting port: recorded while
 * POSTING_EVENTS is shadow or strict, never built while it is off. Pure.
 * The subject is the fiscal period valued, dated balansdagen; the amount is
 * the net effect on the result (unrealised gains on 3960 and 8331 less losses
 * on 7960 and 8336), a SEK magnitude, filed under finance.banking (whose key
 * names currency results). No party: one verifikat values every open
 * receivable and payable and every valutakonto.
 */
export function currencyRevaluationBusinessEvent(args: {
  fiscalPeriodId: string
  closingDate: string
  netEffect: number
  linkBasis: LinkBasisColumns
}): BusinessEventDraft {
  const amount = Math.abs(args.netEffect)
  return {
    kind: 'ledger.currency_revaluation',
    category: 'finance.banking',
    occurredOn: args.closingDate,
    subject: { type: 'fiscal_period', id: args.fiscalPeriodId },
    currency: 'SEK',
    amount,
    amountSek: amount,
    ...postingEvidence(args.linkBasis),
    mappingVersion: mappingVersion('currencyRevaluation'),
    jurisdiction: 'SE',
  }
}

/** A currency_revaluation verifikat by what it turns back: source_id names the revaluation of an återföring. */
export interface RevaluationSourceRow {
  id: string
  source_id: string | null
}

/**
 * The revaluations that an återföring in their own fiscal year turned back.
 * Given currency_revaluation verifikat of one fiscal year, the ids of the
 * revaluations among them that an återföring among them names in source_id:
 * a month end's revaluation, turned back the next day
 * (currency-revaluation-monthly.ts). Given the stornoed ones too, a month
 * end's revaluation whose återföring was stornoed is among them as well. The
 * balansdag revaluation is turned back in the next year
 * (syncCurrencyRevaluationReversals) and is never among them, and neither is
 * the previous year's revaluation that this year's first återföring names.
 * The year-end close and the reopen of a year read a month's pair as the
 * month's, not as the year's valuation. Pure.
 */
export function revaluationsTurnedBackInYear(rows: RevaluationSourceRow[]): Set<string> {
  const ids = new Set(rows.map((row) => row.id))
  const turnedBack = new Set<string>()
  for (const row of rows) {
    if (row.source_id != null && ids.has(row.source_id)) turnedBack.add(row.source_id)
  }
  return turnedBack
}

/** A currency_revaluation verifikat of one fiscal year, posted or stornoed. */
export interface YearRevaluationRow extends RevaluationSourceRow {
  status: string
  entry_date: string
  voucher_series?: string | null
  voucher_number?: number | null
  /**
   * The date of the posted storno that reverses it, the earliest if there
   * were more; null or absent when none does. A storno counts from its
   * commit, also before its original is marked reversed.
   */
  stornoed_on?: string | null
}

/**
 * The year's currency_revaluation verifikat that are booked: posted, or
 * stornoed since (reversed), each with the date of its posted storno. A
 * draft or a cancelled one is not. Every page is read (fetchAllRows) in a
 * stable order, by date and then id, so a pair is never judged with one
 * half cut off by PostgREST's row cap, and the halves left standing are
 * stornoed in date order.
 */
export async function readYearRevaluations(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
): Promise<YearRevaluationRow[]> {
  const rows = await readRevaluationPages<YearRevaluationRow>(({ from, to }) =>
    supabase
      .from('journal_entries')
      .select('id, source_id, status, entry_date, voucher_series, voucher_number')
      .eq('company_id', companyId)
      .eq('fiscal_period_id', fiscalPeriodId)
      .eq('source_type', 'currency_revaluation')
      .in('status', ['posted', 'reversed'])
      .order('entry_date', { ascending: true })
      .order('id', { ascending: true })
      .range(from, to),
  )
  if (rows.length === 0) return rows
  const stornoedOn = await postedStornoDates(supabase, companyId, rows.map((row) => row.id))
  return rows.map((row) => ({ ...row, stornoed_on: stornoedOn.get(row.id) ?? null }))
}

/**
 * The date of the posted storno that reverses each of `entryIds`, the
 * earliest if there were more (source_type storno, reverses_id). The ids go
 * in slices of ID_READ_CHUNK; every page is read.
 */
async function postedStornoDates(
  supabase: SupabaseClient,
  companyId: string,
  entryIds: string[],
): Promise<Map<string, string>> {
  const earliest = new Map<string, string>()
  for (const slice of chunk(entryIds, ID_READ_CHUNK)) {
    const stornos = await readRevaluationPages<{ id: string; reverses_id: string; entry_date: string }>(({ from, to }) =>
      supabase
        .from('journal_entries')
        .select('id, reverses_id, entry_date')
        .eq('company_id', companyId)
        .eq('source_type', 'storno')
        .eq('status', 'posted')
        .in('reverses_id', slice)
        .order('entry_date', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to),
    )
    for (const storno of stornos) {
      const known = earliest.get(storno.reverses_id)
      if (known === undefined || storno.entry_date < known) earliest.set(storno.reverses_id, storno.entry_date)
    }
  }
  return earliest
}

/** Whether a verifikat of the year still stands: posted, and no posted storno reverses it. Pure. */
function revaluationRowStands(row: YearRevaluationRow): boolean {
  return row.status === 'posted' && row.stornoed_on == null
}

/**
 * Every page of a read of currency_revaluation verifikat (fetchAllRows),
 * each row once. The caller orders by date and then id, a total order, so no
 * row is skipped or read twice across the pages. A page that cannot be read
 * throws BookkeepingDatabaseError with the database's SQLSTATE.
 */
async function readRevaluationPages<T extends { id: string }>(
  page: (range: { from: number; to: number }) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
): Promise<T[]> {
  try {
    return await fetchAllRows<T>(page, { dedupeBy: (row) => row.id })
  } catch (err) {
    throw new BookkeepingDatabaseError(
      'check_existing_revaluation',
      err instanceof Error ? err.message : 'fetch failed',
      (err as { code?: string } | null)?.code,
    )
  }
}

/**
 * The halves of the year's month-end pairs (currency-revaluation-monthly.ts)
 * left standing alone, each with its month end: the återföring of a
 * revaluation stornoed by hand, and a revaluation whose återföring was
 * stornoed. Either keeps the month end's valuation, or its opposite, in the
 * ledger after the month is over, where the balansdag revaluation, measured
 * from the original rate again, values the same items once more. A pair is a
 * revaluation and the återföringar of the same year that name it; a
 * verifikat stands while it is posted and no posted storno reverses it
 * (stornoed_on). month_end_revaluation_halves_left_standing reads the same
 * in SQL (migration 20261212160200). Pure.
 */
export function monthEndHalvesLeftStanding(
  rows: YearRevaluationRow[],
): Array<{ monthEnd: string; entry: YearRevaluationRow }> {
  const byId = new Map(rows.map((row) => [row.id, row]))
  const reversalsOf = new Map<string, YearRevaluationRow[]>()
  for (const row of rows) {
    const revaluation = row.source_id == null ? undefined : byId.get(row.source_id)
    if (!revaluation || revaluation.source_id != null) continue
    reversalsOf.set(revaluation.id, [...(reversalsOf.get(revaluation.id) ?? []), row])
  }
  const standing: Array<{ monthEnd: string; entry: YearRevaluationRow }> = []
  for (const [revaluationId, reversals] of reversalsOf) {
    const revaluation = byId.get(revaluationId) as YearRevaluationRow
    const standingReversals = reversals.filter(revaluationRowStands)
    const monthEnd = revaluation.entry_date
    if (!revaluationRowStands(revaluation)) {
      for (const entry of standingReversals) standing.push({ monthEnd, entry })
    } else if (standingReversals.length === 0) {
      standing.push({ monthEnd, entry: revaluation })
    }
  }
  return standing
}

/**
 * Whether a revaluation dated `monthEnd` stands in the year, so the month
 * end is booked: judged by what the pair leaves in the ledger on each day.
 * The month end is free again only when the revaluation and every
 * återföring of it are stornoed, each on its own date (stornoed_on). A
 * storno dated later, as the year's revaluation stornoes a half left alone
 * on the balansdag, leaves the half's effect in the ledger until then, so a
 * new pair would count the month twice in that time. A revaluation stornoed
 * with no återföring of its own (the shape from before the återföring was
 * its own verifikat, when the storno itself turned the month back) stands
 * too. commit_monthly_currency_revaluation reads the same rule under the
 * company lock (migration 20261212160200). Pure.
 */
export function monthEndRevaluationStands(rows: YearRevaluationRow[], monthEnd: string): boolean {
  const stornoedOnItsOwnDate = (row: YearRevaluationRow) => row.stornoed_on === row.entry_date
  return rows.some((row) => {
    if (row.source_id != null || row.entry_date !== monthEnd) return false
    const reversals = rows.filter((other) => other.source_id === row.id)
    return !(stornoedOnItsOwnDate(row) && reversals.length > 0 && reversals.every(stornoedOnItsOwnDate))
  })
}

/**
 * Keep each month end's pair in step, as the close keeps the balansdag pair
 * (syncCurrencyRevaluationReversals): the half left standing after the other
 * half was stornoed (monthEndHalvesLeftStanding) is stornoed too, through the
 * posting port and the engine. An ordinary storno, in the verifikat's own
 * year and series (BFL 5 kap. 5 §; BFNAR 2013:2 punkt 2.17-2.18).
 *
 * `on` dates every storno: the balansdag, when the year's revaluation runs
 * on it (executeCurrencyRevaluation, which refuses another day while a half
 * stands alone). The close posts on that day itself, so a lock over the
 * month does not stop it, and the leftover is gone from the balansdag the
 * valuation is made on. A half dated after `on` is outside that valuation
 * and is left. Only this storno of a half leaves the half's own date (the
 * engine's monthEndPairRepair): every other storno of one keeps it.
 * Without `on` each storno is dated its own verifikat's date, the engine's
 * default (a month end booked again). `monthEnd` keeps it to that month
 * end's pair. Each storno and the mark on its half are posted in one
 * transaction (commit_month_end_revaluation_half_storno).
 *
 * A storno another request made first counts as done only when a posted
 * storno is read to take the half back by the date this one would have:
 * the engine answers a storno it posted and then had to cancel as already
 * reversed too, and the half still stands then. Returns the ids of the
 * verifikat stornoed here.
 */
export async function stornoMonthEndHalvesLeftStanding(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  rows: YearRevaluationRow[],
  options: { on?: string; monthEnd?: string; linkBasis?: LinkBasisColumns } = {},
): Promise<string[]> {
  const linkBasis = options.linkBasis ?? linkBasisColumns('user_created')
  const stornoed: string[] = []
  for (const { monthEnd, entry } of monthEndHalvesLeftStanding(rows)) {
    if (options.monthEnd !== undefined && monthEnd !== options.monthEnd) continue
    if (options.on !== undefined && entry.entry_date > options.on) continue
    try {
      await postingPort.reverseJournalEntry({
        supabase,
        companyId,
        userId,
        entryId: entry.id,
        ...(options.on !== undefined ? { reversalDate: options.on, options: { monthEndPairRepair: true } } : {}),
        event: () => voucherStornoBusinessEvent({ entryId: entry.id, occurredOn: todayIsoStockholm(), linkBasis }),
        role: 'reversal',
      })
    } catch (err) {
      if (!(err instanceof CannotReverseNonPostedError || err instanceof EntryAlreadyReversedError)) throw err
      if (!(await stornoedBy(supabase, companyId, entry.id, options.on ?? entry.entry_date))) throw err
      continue
    }
    stornoed.push(entry.id)
  }
  return stornoed
}

/** Whether a posted storno dated `date` or earlier reverses the verifikat. */
async function stornoedBy(supabase: SupabaseClient, companyId: string, entryId: string, date: string): Promise<boolean> {
  const stornoedOn = (await postedStornoDates(supabase, companyId, [entryId])).get(entryId)
  return stornoedOn !== undefined && stornoedOn <= date
}

/**
 * The closing entry standing posted in a fiscal year, linked to it or not: a
 * close that stopped halfway leaves one that closing_entry_id does not name.
 * The rule refuse_second_year_closing holds in the database (migration
 * 20261221150000).
 */
export function postedClosingEntries(supabase: SupabaseClient, companyId: string, fiscalPeriodId: string) {
  return supabase
    .from('journal_entries')
    .select('id, voucher_series, voucher_number')
    .eq('company_id', companyId)
    .eq('fiscal_period_id', fiscalPeriodId)
    .eq('source_type', 'year_end')
    .like('description', 'Årsbokslut %')
    .eq('status', 'posted')
}

/**
 * Why the year-end close cannot run in a year with no closing entry linked:
 * it already has a balansdag revaluation of its own posted, booked alone as
 * the v1 and the MCP door book it. The close books its own and refuses beside
 * another one, so the answer names the verifikat to take back. Null while
 * there is none, with no read.
 *
 * A close that stopped halfway leaves its closing entry posted too, and one
 * that is running looks the same for some seconds. That entry moved the
 * result with the revaluation in it, and is named first: the revaluation
 * reversed alone would leave the result accounts off zero.
 *
 * `rows` are the year's revaluations (readYearRevaluations). Its own is a
 * posted currency_revaluation verifikat in the year that is not the återföring
 * of the previous year's (source_id set, syncCurrencyRevaluationReversals),
 * and not a month end's revaluation, which an återföring of the same year
 * names, posted or stornoed (currency-revaluation-monthly.ts). The close posts
 * it once (executeCurrencyRevaluation); its storno, as a reopened year makes,
 * takes it back. The database holds the same rule where the verifikat is
 * posted (refuse_second_year_currency_revaluation, migration 20261212140100):
 * a change to the one is a change to the other.
 */
export async function bookedRevaluationRefusal(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
  rows: YearRevaluationRow[],
): Promise<{ sv: string; en: string } | null> {
  const posted = postedBalansdagRevaluationIn(rows)
  if (!posted) return null
  const { data, error } = await postedClosingEntries(supabase, companyId, fiscalPeriodId).limit(1)
  if (error) throw new BookkeepingDatabaseError('check_existing_revaluation', error.message, error.code)
  const voucher = formatVoucher(posted)
  if (data?.[0]) {
    const closing = formatVoucher(data[0])
    return {
      sv:
        `Ett bokslut pågår eller har stannat halvvägs: årets valutaomvärdering (verifikat ${voucher}, ${posted.entry_date}) och bokslutsverifikatet (verifikat ${closing}) är bokförda, men året är inte stängt. ` +
        `Är det likadant om några minuter återför du först verifikat ${closing} med storno, sedan verifikat ${voucher}, och kör bokslutet igen.`,
      en:
        `A year-end close is running or stopped halfway: the currency revaluation of the year (verifikat ${voucher}, ${posted.entry_date}) and the closing entry (verifikat ${closing}) are posted, but the year is not closed. ` +
        `If it is still so in a few minutes, reverse verifikat ${closing} first, then verifikat ${voucher}, and run the close again.`,
    }
  }
  return {
    sv:
      `Årets valutaomvärdering är redan bokförd (verifikat ${voucher}, ${posted.entry_date}), och bokslutet bokför sin egen på räkenskapsårets sista dag. ` +
      `Återför verifikat ${voucher} med storno och kör sedan bokslutet. Är verifikatets datum låst flyttar du först tillbaka låsdatumet under Inställningar → Bokföring.`,
    en:
      `The currency revaluation of the year is already posted (verifikat ${voucher}, ${posted.entry_date}), and the year-end close books its own on the last day of the year. ` +
      `Reverse verifikat ${voucher}, then run the close. If its date is locked, first move the lock date back under Settings → Bookkeeping.`,
  }
}

/**
 * Whether the year's open items are valued at the balansdag (ÅRL 4 kap.
 * 13 §): a revaluation dated on that day is posted among the year's
 * revaluations. One dated another day, such as a month end, says nothing
 * about the value then. Pure.
 */
export function valuedOnBalansdag(rows: YearRevaluationRow[], balansdag: string): boolean {
  return rows.some((row) => row.status === 'posted' && row.entry_date === balansdag)
}

/**
 * The balansdag revaluation posted among the year's revaluations, as
 * readYearRevaluations reads them, for a valuation on `onDate` (the
 * balansdag when absent). A month end's revaluation is the month's, not the
 * year's, except on a day its pair stands whole: on or after the month end
 * and before its återföring, which on a month end is the month end itself
 * (the year's revaluation on a mid-year date, v1 as_of_date or MCP
 * closing_date). There it is the valuation of that day already. A pair with
 * a half stornoed does not stand: the half left alone is named by
 * executeCurrencyRevaluation instead (MonthlyRevaluationHalfStandsError).
 * Pure.
 */
function postedBalansdagRevaluationIn(rows: YearRevaluationRow[], onDate?: string): YearRevaluationRow | undefined {
  const monthEnds = revaluationsTurnedBackInYear(rows)
  const pairStandsOn = (revaluation: YearRevaluationRow) => {
    if (onDate === undefined || revaluation.entry_date > onDate || !revaluationRowStands(revaluation)) return false
    const reversals = rows.filter((row) => row.source_id === revaluation.id && revaluationRowStands(row))
    return reversals.length > 0 && reversals.every((row) => row.entry_date > onDate)
  }
  return rows.find(
    (row) => row.status === 'posted' && row.source_id == null && (!monthEnds.has(row.id) || pairStandsOn(row)),
  )
}

/** The balansdag revaluation the close will post, as pendingBalansdagRevaluation answers it. */
export type PendingBalansdagRevaluation = CurrencyRevaluationPreviewWithExclusions & {
  /**
   * What the close's stornoes of the halves of month-end pairs left
   * standing alone on or before the balansdag do to the year's result
   * (stornoMonthEndHalvesLeftStanding, before the valuation is posted):
   * each storno turns its half's lines back, so its effect is the half's
   * with the sign turned. Apart from the valuation's own lines and netEffect,
   * as the close posts each storno as a verifikat of its own. 0 while every
   * pair stands whole.
   */
  monthEndRepairResultEffect: number
}

/**
 * The balansdag revaluation the year-end close will post on the year's
 * result (executeYearEndClosing, step 2) while the year has none of its own
 * posted: the preview the close posts from, read as the year-end preview
 * reads it, with the result effect of the stornoes the close posts before
 * it (monthEndRepairResultEffect). Null once it is posted, the ledger then
 * holding it; a storno of it (a reopened year) makes it pending again.
 */
export async function pendingBalansdagRevaluation(
  supabase: SupabaseClient,
  companyId: string,
  period: { id: string; period_end: string }
): Promise<PendingBalansdagRevaluation | null> {
  const rows = await readYearRevaluations(supabase, companyId, period.id)
  if (postedBalansdagRevaluationIn(rows)) return null
  const preview = await previewCurrencyRevaluation(supabase, companyId, period.period_end)
  return {
    ...preview,
    monthEndRepairResultEffect: await monthEndRepairResultEffect(supabase, companyId, rows, period.period_end),
  }
}

/**
 * What the stornoes of the halves of month-end pairs left standing alone on
 * or before `onDate` do to the result: each half's result effect
 * (resultEffect) with the sign turned, summed. Reads the halves' lines only
 * when there is one.
 */
async function monthEndRepairResultEffect(
  supabase: SupabaseClient,
  companyId: string,
  rows: YearRevaluationRow[],
  onDate: string,
): Promise<number> {
  const halfIds = monthEndHalvesLeftStanding(rows)
    .filter(({ entry }) => entry.entry_date <= onDate)
    .map(({ entry }) => entry.id)
  if (halfIds.length === 0) return 0
  const { data, error } = await supabase
    .from('journal_entries')
    .select('id, lines:journal_entry_lines(account_number, debit_amount, credit_amount)')
    .eq('company_id', companyId)
    .in('id', halfIds)
  if (error) throw new BookkeepingDatabaseError('load_month_end_revaluation_pair', error.message, error.code)
  const halves = (data ?? []) as Array<{ id: string; lines: PostedRevaluationLine[] | null }>
  if (halves.length !== halfIds.length) {
    throw new BookkeepingDatabaseError('load_month_end_revaluation_pair', 'a half of a month end pair was not found')
  }
  let effect = 0
  for (const half of halves) {
    const lines = (half.lines ?? []).map((line) => ({
      account_number: line.account_number,
      debit_amount: Number(line.debit_amount) || 0,
      credit_amount: Number(line.credit_amount) || 0,
    }))
    effect -= resultEffect(lines)
  }
  return roundOre(effect)
}

/**
 * A revaluation is booked only once the day it values is over in Sweden: the
 * open items and the balances of the valutakonton are the day's closing ones
 * (ÅRL 4 kap. 13 §), and until then a payment or an invoice changes them. The
 * rate says nothing about that: the one 31 December takes is out on 30
 * December. Asked by every door that books or stages one; the preview
 * (previewCurrencyRevaluation) posts nothing and is not held to it.
 */
export function assertRevaluationDayOver(closingDate: string): void {
  if (!hasEnded(closingDate, todayIsoStockholm())) {
    throw new RevaluationDayNotOverError(closingDate, addDaysIso(closingDate, 1))
  }
}

/**
 * Execute currency revaluation for a fiscal period.
 * Creates a journal entry with source_type 'currency_revaluation'.
 *
 * Posting port (step 2g): the verifikat goes through lib/posting, which hands
 * the engine its input unchanged and, while POSTING_EVENTS is on, records
 * ledger.currency_revaluation first. Its link basis is the request's own
 * (linkBasisColumns): a person, an approved operation, an API client or the
 * year-end close that runs it as its step 2.
 *
 * Before the valuation is posted, each month end's pair in the year is put
 * in step (stornoMonthEndHalvesLeftStanding): a half left standing after the
 * other half was stornoed by hand is stornoed on `closingDate`, so the
 * balansdag value is the valuation's alone: monetary items at the balansdag
 * rate (ÅRL 4 kap. 13 §; BFNAR 2012:1 punkt 30.3; BFNAR 2016:10 punkt 13.5
 * and 17.8). Only on the balansdag, the fiscal year's last day: on another
 * day (v1 as_of_date, MCP closing_date) a half standing alone on or before it
 * refuses the run before any write (MonthlyRevaluationHalfStandsError), and
 * the way out is its storno on its own date. A half a storno by hand leaves
 * alone after the year was read is caught where the valuation is posted:
 * commit_journal_entry refuses it beside the half, under the company lock
 * (refuse_revaluation_beside_month_end_half, migration 20261212160200), and
 * the run reads the year again, so the half is stornoed first on the
 * balansdag and named on another day.
 *
 * Returns null if no foreign-currency items exist.
 * Throws CurrencyRevaluationAlreadyExistsError if the year has its own
 * revaluation posted (idempotency). The read below cannot see a request that
 * has read the year and not yet posted (a double click on the year-end close,
 * two tabs, the close beside the v1 door), so the rule is held where the
 * verifikat is posted: refuse_second_year_currency_revaluation (migration
 * 20261212140100) refuses a second one under the company lock, and the
 * request that commits second gets the same error, with no voucher number
 * drawn and its draft cancelled.
 * Throws ClosingRateUnavailableError if any required balansdagen rate is
 * missing: this entry must never be computed from an estimated rate.
 * Throws RevaluationDayNotOverError while the day valued is not over.
 */
export async function executeCurrencyRevaluation(
  supabase: SupabaseClient,
  companyId: string,
  closingDate: string,
  fiscalPeriodId: string,
  userId?: string
): Promise<CurrencyRevaluationResultWithExclusions | null> {
  assertRevaluationDayOver(closingDate)
  let preview: CurrencyRevaluationPreviewWithExclusions | undefined
  for (let attempt = 1; ; attempt += 1) {
    // Idempotency check: prevent double revaluation. The återföring of the
    // previous year's revaluation (source_id set, see
    // syncCurrencyRevaluationReversals) sits in this year too and is not one,
    // and neither is a month end's revaluation, which an återföring of the
    // same year names, posted or stornoed (currency-revaluation-monthly.ts),
    // unless its pair stands on the day valued.
    const rows = await readYearRevaluations(supabase, companyId, fiscalPeriodId)
    if (postedBalansdagRevaluationIn(rows, closingDate)) {
      throw new CurrencyRevaluationAlreadyExistsError()
    }

    // A half of a month end's pair left standing alone on or before the day
    // valued is stornoed off its own date only on the balansdag of its
    // fiscal year, below. On another day the run would value the items
    // beside the month end's valuation or its opposite, so it is refused
    // before any write.
    const halvesInReach = monthEndHalvesLeftStanding(rows).filter(({ entry }) => entry.entry_date <= closingDate)
    if (halvesInReach.length > 0) {
      const { data: period, error: periodError } = await supabase
        .from('fiscal_periods')
        .select('period_end')
        .eq('id', fiscalPeriodId)
        .eq('company_id', companyId)
        .maybeSingle()
      if (periodError) {
        throw new BookkeepingDatabaseError('load_month_end_revaluation_pair', periodError.message, periodError.code)
      }
      if ((period as { period_end: string } | null)?.period_end !== closingDate) {
        const { entry, monthEnd } = halvesInReach[0]!
        throw new MonthlyRevaluationHalfStandsError(entry.id, entry.entry_date, monthEnd, closingDate)
      }
    }

    if (preview === undefined) {
      const scope = await requireFxExposureScope(supabase, companyId)
      preview = await previewCurrencyRevaluation(supabase, companyId, closingDate, { scope })

      // Refuse before anything is posted. Checked ahead of the empty-preview
      // shortcut on purpose: when every currency lacks a closing rate the
      // item list is also empty, and returning null there would report
      // "nothing to revalue" for what is really "we could not value it". A
      // partial post is refused too: it would understate the FX result on
      // 3960/7960 while looking like a complete balansdagen valuation (ÅRL 4
      // kap. 13 §).
      if (preview.missingClosingRates.length > 0) {
        throw new ClosingRateUnavailableError(preview.missingClosingRates)
      }
    }

    // A month end's pair with one half stornoed by hand: the other half is
    // stornoed on this balansdag (another day was refused above), also when
    // nothing is left to value, since it stays on 1510/2440 after the items
    // are paid. A refused storno stops the valuation before it is posted.
    await stornoMonthEndHalvesLeftStanding(supabase, companyId, userId ?? companyId, rows, { on: closingDate })

    if (preview.items.length === 0 || preview.lines.length === 0) {
      return null
    }

    const netEffect = preview.netEffect
    try {
      const entry = await postingPort.postJournalEntry({
        supabase,
        companyId,
        userId: userId ?? companyId,
        event: () =>
          currencyRevaluationBusinessEvent({
            fiscalPeriodId,
            closingDate,
            netEffect,
            linkBasis: linkBasisColumns('user_created'),
          }),
        input: {
          fiscal_period_id: fiscalPeriodId,
          entry_date: closingDate,
          description: `Omvärdering utländsk valuta ${closingDate}`,
          source_type: 'currency_revaluation',
          voucher_series: 'A',
          lines: preview.lines,
        },
      })
      return { entry, preview }
    } catch (err) {
      // A half left standing alone since the year was read: the valuation
      // was refused beside it and its draft cancelled. Read the year again.
      if (attempt < VALUATION_ATTEMPTS && isRefusedBesideMonthEndHalf(err)) continue
      // Another request posted the year's own after this one read the year.
      if (isSecondYearRevaluationRefusal(err)) throw new CurrencyRevaluationAlreadyExistsError()
      throw err
    }
  }
}

/** How many times the year's revaluation reads the year again after a half was left alone beside it. */
const VALUATION_ATTEMPTS = 3

/**
 * commit_journal_entry's refusal of a valuation beside half of a month end's
 * pair left standing alone (refuse_revaluation_beside_month_end_half,
 * migration 20261212160200), as createJournalEntry carries it.
 */
function isRefusedBesideMonthEndHalf(err: unknown): boolean {
  return (
    err instanceof BookkeepingDatabaseError &&
    err.pgCode === 'PT409' &&
    err.cause === 'FX_MONTHLY_REVALUATION_HALF_STANDS'
  )
}

/**
 * Whether the database refused the posting because the fiscal year has its
 * own currency revaluation posted already (refuse_second_year_currency_revaluation:
 * PT409 CURRENCY_REVALUATION_ALREADY_EXISTS, raised under the company lock).
 */
function isSecondYearRevaluationRefusal(err: unknown): boolean {
  return (
    err instanceof BookkeepingDatabaseError &&
    err.pgCode === 'PT409' &&
    err.cause === CURRENCY_REVALUATION_ALREADY_EXISTS
  )
}

/** A revaluation's lines as the återföring reads them back from the ledger. */
export interface PostedRevaluationLine {
  account_number: string
  debit_amount: number | string | null
  credit_amount: number | string | null
  line_description?: string | null
  currency?: string | null
  amount_in_currency?: number | string | null
}

/**
 * The lines of a revaluation's återföring: every line of the posted
 * revaluation on the opposite side, öre-rounded. Pure. A valutakonto's line
 * keeps its currency and its 0 in it, for the reason the revaluation stamps
 * them (lib/bookkeeping/cash-account-revaluation.ts): unlabelled, the
 * återföring would leave the account without a balance in its currency.
 */
export function revaluationReversalLines(lines: PostedRevaluationLine[]): CreateJournalEntryLineInput[] {
  return lines.map((line) => ({
    account_number: line.account_number,
    debit_amount: roundOre(Number(line.credit_amount) || 0),
    credit_amount: roundOre(Number(line.debit_amount) || 0),
    line_description: `Återföring: ${line.line_description ?? ''}`.trim(),
    ...(isKronorCurrency(line.currency)
      ? {}
      : { currency: line.currency as string, amount_in_currency: Number(line.amount_in_currency) || 0 }),
  }))
}

/** What the lines do to the result (credit less debit on classes 3-8), öre-rounded. Pure. */
function resultEffect(lines: CreateJournalEntryLineInput[]): number {
  let net = 0
  for (const line of lines) {
    const accountClass = line.account_number.charAt(0)
    if (accountClass >= '3' && accountClass <= '8') net += line.credit_amount - line.debit_amount
  }
  return roundOre(net)
}

export interface CurrencyRevaluationReversals {
  /** Återföringar posted now: one per revaluation that stood without one. */
  posted: JournalEntry[]
  /** Återföringar stornoed now, because the revaluation they turned back was stornoed since. */
  stornoed: string[]
}

interface RevaluationRow {
  id: string
  entry_date: string
  status: string
  lines: PostedRevaluationLine[] | null
}

/**
 * Turn the year's revaluations back on the first day of the next year
 * (återföring, accounted#58).
 *
 * Every revaluation here is measured from the ORIGINAL booking rate, and every
 * payment door clears 1510 / 2440 at that rate. A balansdag revaluation left
 * standing into the next year was therefore counted twice on 3960 / 7960: by
 * the payment's realised difference, which runs from the original rate again,
 * and by the next revaluation, measured from the original rate once more. With
 * the återföring the ledger is back on the original rate from the next year's
 * first day, the convention the monthly revaluation already follows: the
 * closed year keeps its balansdag valuation (ÅRL 4 kap. 13 §), and the next
 * year books only the difference that arises in it.
 *
 * Not a storno: the valuation was right on balansdagen, and a storno stays in
 * its original's year (BFL 5 kap 5 §). The återföring is an ordinary verifikat
 * in the next year, dated its first day, source_type currency_revaluation,
 * naming the revaluation it turns back in source_id (which is how the
 * idempotency check of executeCurrencyRevaluation tells the two apart), with
 * every line on the opposite side. Through the posting port and the engine.
 *
 * Idempotent, and it keeps the pair in step: a revaluation that already has
 * its återföring gets none again, and the återföring of a revaluation that has
 * been stornoed since (a reopened year, a storno by hand after a failed close)
 * is stornoed, so the next year never turns back a valuation the closed year
 * no longer holds. `nextPeriod` is resolved only when there is something to
 * post or storno, so a year without a revaluation reads one query and creates
 * nothing. A month end's revaluation (currency-revaluation-monthly.ts) has its
 * återföring in its own year, the day after it, and gets none here: the
 * year's revaluation (executeCurrencyRevaluation, the close's step before
 * this one) has kept that pair in step already.
 */
export async function syncCurrencyRevaluationReversals(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  closedPeriodId: string,
  nextPeriod: () => Promise<{ id: string; period_start: string }>,
  options: { linkBasis?: LinkBasisColumns } = {},
): Promise<CurrencyRevaluationReversals> {
  // Every page of both reads (fetchAllRows), in date and then id order: a
  // revaluation or an återföring cut off by PostgREST's row cap would leave a
  // revaluation without its återföring, or post a second one.
  const revaluations = await readRevaluationPages<RevaluationRow>(({ from, to }) =>
    supabase
      .from('journal_entries')
      .select('id, entry_date, status, lines:journal_entry_lines(account_number, debit_amount, credit_amount, line_description, currency, amount_in_currency)')
      .eq('company_id', companyId)
      .eq('fiscal_period_id', closedPeriodId)
      .eq('source_type', 'currency_revaluation')
      .is('source_id', null)
      .in('status', ['posted', 'reversed'])
      .order('entry_date', { ascending: true })
      .order('id', { ascending: true })
      .range(from, to),
  )
  if (revaluations.length === 0) return { posted: [], stornoed: [] }

  const next = await nextPeriod()

  // The återföring of the balansdag revaluation sits in the next year, on
  // its first day. A month end's revaluation has its own in this year, the
  // day after it, posted with it in one transaction
  // (currency-revaluation-monthly.ts): that pair is the company's own
  // periodbokslut and gets no other återföring. It is told apart by its
  // återföring of the same year, posted or stornoed: a half left alone is
  // stornoed by the year's revaluation before this runs
  // (stornoMonthEndHalvesLeftStanding). Read by the two years and kept here
  // to the ones that name a revaluation of the year, so the request carries
  // no list of ids, however many revaluations the year holds.
  const revaluationIds = new Set(revaluations.map((r) => r.id))
  const reversalRows = (
    await readRevaluationPages<{ id: string; source_id: string; fiscal_period_id: string; status: string }>(({ from, to }) =>
      supabase
        .from('journal_entries')
        .select('id, source_id, fiscal_period_id, status')
        .eq('company_id', companyId)
        .in('fiscal_period_id', [closedPeriodId, next.id])
        .eq('source_type', 'currency_revaluation')
        .in('status', ['posted', 'reversed'])
        .not('source_id', 'is', null)
        .order('entry_date', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to),
    )
  ).filter((row) => revaluationIds.has(row.source_id))
  const monthEnds = revaluationsTurnedBackInYear([
    ...revaluations.map((r) => ({ id: r.id, source_id: null })),
    ...reversalRows.filter((row) => row.fiscal_period_id === closedPeriodId),
  ])
  const reversalsOf = new Map<string, string[]>()
  for (const row of reversalRows) {
    if (row.fiscal_period_id !== next.id || row.status !== 'posted') continue
    reversalsOf.set(row.source_id, [...(reversalsOf.get(row.source_id) ?? []), row.id])
  }

  const linkBasis = options.linkBasis ?? linkBasisColumns('user_created')
  const result: CurrencyRevaluationReversals = { posted: [], stornoed: [] }

  for (const revaluation of revaluations) {
    if (monthEnds.has(revaluation.id)) continue
    const reversals = reversalsOf.get(revaluation.id) ?? []

    if (revaluation.status !== 'posted') {
      for (const entryId of reversals) {
        await postingPort.reverseJournalEntry({
          supabase,
          companyId,
          userId,
          entryId,
          event: () =>
            yearEndStornoBusinessEvent({ fiscalPeriodId: next.id, occurredOn: todayIsoStockholm(), linkBasis }),
          role: 'reversal',
        })
        result.stornoed.push(entryId)
      }
      continue
    }

    if (reversals.length > 0) continue
    const lines = revaluationReversalLines(revaluation.lines ?? [])
    if (lines.length === 0) continue

    const entry = await postingPort.postJournalEntry({
      supabase,
      companyId,
      userId,
      event: () =>
        currencyRevaluationBusinessEvent({
          fiscalPeriodId: next.id,
          closingDate: next.period_start,
          netEffect: resultEffect(lines),
          linkBasis,
        }),
      input: {
        fiscal_period_id: next.id,
        entry_date: next.period_start,
        description: `Återföring omvärdering utländsk valuta ${revaluation.entry_date}`,
        source_type: 'currency_revaluation',
        source_id: revaluation.id,
        // No voucher_series: the engine takes the company's series for
        // currency_revaluation from its map, as new year-end vouchers do.
        lines,
      },
    })
    result.posted.push(entry)
  }

  return result
}
