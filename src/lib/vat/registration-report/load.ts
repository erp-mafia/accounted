import type { SupabaseClient } from '@supabase/supabase-js'
import { mapWithConcurrency } from '@/lib/concurrency'
import { fetchEntriesWithAccountLines, type AccountLinesEntry } from '@/lib/bookkeeping/entry-lines'
import { findOpeningBalanceFloor, sumAccountBalance } from '@/lib/bookkeeping/ledger-balance'
import { fetchLastEcbEuroRates } from '@/lib/currency/ecb'
import { addDaysIso } from '@/lib/dates/iso'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import { calculatePeriodDates } from '@/lib/reports/period-dates'
import { fetchInvoiceDeferralShares, readDeferredSaleLines } from '@/lib/reports/vat-declaration'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import type { VatRegistrationPurpose } from '@/lib/vat/vat-registration-rules'
import { fetchVatRegistrations, type VatRegistrationDto } from '@/lib/vat/vat-registrations'
import type { MomsPeriod } from '@/types'
import { euBuyersByEntry } from './buyers'
import {
  classifyRegistrationEntries,
  type ClassifyInput,
  type CurrencyLine,
  type LeftOutReason,
  type PurchaseDocument,
  type RegistrationClassification,
  type SaleDocument,
} from './classify'
import { documentsNotCounted, documentsOfPeriod } from './documents'
import { accountSide, isVatPurpose, type RegistrationEntry } from './movement'
import { assumedFiling, filingEnds, periodHolding, PERIODS_PER_YEAR, registrationPeriodType } from './period'
import { purchaseDocument, purchaseInvoicesByEntry, type PurchaseInvoice } from './purchases'
import { fetchCurrencyLines, originalsOf, rateSourcesOf } from './rate-days'
import { buildVatRegistrationReport, datesWithoutRate, type BuiltReport, type PublishedRates } from './report'
import { saleDocument, saleInvoicesByEntry, type SaleInvoice } from './sales'
import type { VatRegistrationReport } from './types'

/**
 * Reads a period of a VAT registration's books and builds its report
 * (./classify.ts, ./report.ts). Read-only.
 *
 * Every query names the company: an API key's client passes no RLS. A read
 * that fails fails the report, since a figure without one of its lines looks
 * just like a figure.
 */

export interface VatRegistrationReportInput {
  vat_registration_id: string
  /** Left out: how often the country's return is filed (registrationPeriodType). */
  period_type?: MomsPeriod
  year: number
  period: number
}

/** OperationOutcome without its dry run, which a read does not have. */
type ReadOutcome<T> = { ok: true; data: T } | Extract<OperationOutcome<T>, { ok: false }>

const PURCHASE_PURPOSES: ReadonlySet<VatRegistrationPurpose> = new Set(['output_vat_self', 'input_vat', 'input_vat_self'])
const isSalePurpose = (purpose: VatRegistrationPurpose) => purpose === 'output_vat' || purpose.startsWith('sales_')

/** The posted verifikat that move a year's result to equity and so empty its sales accounts, linked to the year or not. */
async function resultClosingEntries(supabase: SupabaseClient, companyId: string, start: string, end: string): Promise<string[]> {
  const years = await supabase.from('fiscal_periods').select('id')
    .eq('company_id', companyId).lte('period_start', end).gte('period_end', start)
  if (years.error) throw new Error(`the fiscal years could not be read: ${years.error.message}`)
  const answers = await Promise.all((years.data ?? []).map(({ id }) =>
    supabase.rpc('result_closing_entry_ids', { p_company_id: companyId, p_fiscal_period_id: id })))
  return answers.flatMap(({ data, error }) => {
    if (error) throw new Error(`result_closing_entry_ids failed: ${error.message}`)
    return Array.isArray(data) ? data.map(String) : []
  })
}

/** The verifikat of the period that are no VAT of it: opening balances, the kontantmetod's year-end reversals, the posted bokslut. */
async function leftOutEntries(
  supabase: SupabaseClient,
  companyId: string,
  start: string,
  end: string,
): Promise<Map<string, LeftOutReason>> {
  const [special, closings] = await Promise.all([
    // Its settlement shapes are the Swedish accounts'; with no accounts named it
    // answers the opening balances and the cut-off reversals alone.
    fetchAllRows<{ journal_entry_id: string; reason: string }>(({ from, to }) =>
      supabase.rpc('vat_declaration_special_entries', {
        p_company_id: companyId,
        p_start: start,
        p_end: end,
        p_net_shape_ruta_accounts: [],
        p_net_shape_net_accounts: [],
        p_ruta_accounts: [],
        p_net_accounts: [],
      }).order('journal_entry_id', { ascending: true }).range(from, to),
    ),
    resultClosingEntries(supabase, companyId, start, end),
  ])
  const reasons: readonly LeftOutReason[] = ['counted_opening_balance', 'carried_opening_balance', 'kontantmetod_cutoff']
  const leftOut = new Map<string, LeftOutReason>()
  for (const row of special) {
    const reason = reasons.find((candidate) => candidate === row.reason)
    if (reason) leftOut.set(row.journal_entry_id, reason)
  }
  // Posted ones only: a reversed bokslut and its storno cancel by themselves.
  for (const id of closings) leftOut.set(id, 'closing')
  return leftOut
}

/** What the documents behind each verifikat say together, where they say one thing. */
function documentsOf<Raw, Document>(byEntry: ReadonlyMap<string, readonly Raw[]>, read: (raw: readonly Raw[]) => Document | null): Map<string, Document> {
  return new Map([...byEntry].flatMap(([entryId, raw]) => {
    const document = read(raw)
    return document ? [[entryId, document] as const] : []
  }))
}

/**
 * SEK per unit of the return's currency as the ECB last published on each
 * day: for a currency other than euro, through what a euro was in each of the
 * two (Directive 2006/112/EC, article 91(2)). A day without one is left out;
 * the report then says which verifikat lack a rate.
 */
async function publishedRates(currency: string, dates: readonly string[]): Promise<PublishedRates | null> {
  if (dates.length === 0) return null
  const [krona, own] = await Promise.all([fetchLastEcbEuroRates('SEK', dates), fetchLastEcbEuroRates(currency, dates)])
  if (!krona.ok || !own.ok) return null
  const byDate = new Map<string, number>()
  for (const [day, { rate }] of krona.rates) {
    const perEuro = own.rates.get(day)?.rate
    if (perEuro) byDate.set(day, rate / perEuro)
  }
  return { source: 'ecb', byDate }
}

/** The posted verifikat with a line on the accounts, the reversed ones and their stornos too, each with every line. */
async function entriesOn(supabase: SupabaseClient, companyId: string, accounts: string[], start: string, end: string): Promise<AccountLinesEntry[]> {
  if (accounts.length === 0) return []
  const entries = await fetchEntriesWithAccountLines(supabase, companyId, { start, end, accounts, statuses: ['posted', 'reversed'], allLines: true })
  // Older than vat_registrations itself, so a database that has the one has the other.
  if (entries === null) throw new Error('get_entries_with_account_lines is missing')
  return entries
}

/**
 * The last filing period to end before the report's, and the days since it:
 * what it left to settle is read from its own verifikat. Two balances cannot
 * say it, since a settlement can be booked between them.
 */
async function filingPeriodBefore(supabase: SupabaseClient, companyId: string, registration: VatRegistrationDto, start: string) {
  const dayBefore = addDaysIso(start, -1)
  // The day before it began, itself the end of one.
  const from = filingEnds(registrationPeriodType(registration.country), addDaysIso(start, -366), dayBefore).at(-2)!
  const vatAccounts = registration.accounts.filter((account) => isVatPurpose(account.purpose))
  const [earlier, held] = await Promise.all([
    entriesOn(supabase, companyId, vatAccounts.map((account) => account.account_number), addDaysIso(from, 1), dayBefore),
    Promise.all(vatAccounts.map(async ({ account_number, purpose }) => {
      // An ingående balans restates what was booked before it.
      const opened = await findOpeningBalanceFloor(supabase, companyId, account_number, from)
      const sum = await sumAccountBalance(supabase, companyId, account_number, { fromDate: opened?.date, cutoffDate: from, strict: true })
      return [account_number, -accountSide(purpose) * sum] as const
    })),
  ])
  return { from, earlier, vatBefore: new Map(held) }
}

/** Each account's debit less credit in the period, from the ledger's own sums and not from the verifikat the report read. */
async function ledgerMovements(
  supabase: SupabaseClient,
  companyId: string,
  accounts: readonly string[],
  start: string,
  end: string,
): Promise<Map<string, number>> {
  const sums = await Promise.all(accounts.map((account) =>
    sumAccountBalance(supabase, companyId, account, { fromDate: start, cutoffDate: end })))
  return new Map(accounts.map((account, i) => {
    const sum = sums[i]
    if (sum === null) throw new Error(`the ledger could not be read for account ${account}`)
    return [account, sum]
  }))
}

type Period = VatRegistrationReport['period']

/** Every account the report reads. The settlement account alone says nothing it shows: a payment. */
const accountsRead = (registration: VatRegistrationDto) =>
  registration.accounts.filter((account) => account.purpose !== 'settlement').map((account) => account.account_number)

interface PeriodRead {
  entries: AccountLinesEntry[]
  invoices: ReadonlyMap<string, SaleInvoice[]>
  purchases: ReadonlyMap<string, PurchaseInvoice[]>
  classification: RegistrationClassification
}

/** A period's verifikat, the documents behind them, and what each is to the registration. */
async function readPeriod(
  supabase: SupabaseClient,
  companyId: string,
  registration: VatRegistrationDto,
  /** The VAT accounts of the company's other registrations, with the side each grows on. */
  otherVatSides: ReadonlyMap<string, 1 | -1>,
  { period_type, start, end }: Period,
  /** The earlier periods that are read already, by their first day. */
  known: Map<string, Promise<PeriodRead>> = new Map(),
): Promise<PeriodRead> {
  const numbersFor = (test: (purpose: VatRegistrationPurpose) => boolean) =>
    new Set(registration.accounts.filter((account) => test(account.purpose)).map((account) => account.account_number))
  const purchaseAccounts = numbersFor((purpose) => PURCHASE_PURPOSES.has(purpose))
  const saleAccounts = numbersFor(isSalePurpose)
  const euAccounts = numbersFor((purpose) => purpose === 'sales_eu')

  const entries = await entriesOn(supabase, companyId, accountsRead(registration), start, end)
  const on = (accounts: ReadonlySet<string>, among: readonly AccountLinesEntry[] = entries) =>
    among.filter((entry) => entry.lines.some((line) => accounts.has(line.account_number)))

  const invoicesRead = saleInvoicesByEntry(supabase, companyId, on(saleAccounts))
  const [currencyLines, before, leftOut, shares, purchases, invoices, buyers] = entries.length === 0
    ? [new Map<string, CurrencyLine[]>(), { from: start, earlier: [], vatBefore: new Map<string, number>() }, new Map<string, LeftOutReason>(), new Map(), new Map<string, PurchaseInvoice[]>(), new Map<string, SaleInvoice[]>(), new Map()] as const
    : await Promise.all([
        fetchCurrencyLines(supabase, entries.map((entry) => entry.id)),
        filingPeriodBefore(supabase, companyId, registration, start),
        leftOutEntries(supabase, companyId, start, end),
        fetchInvoiceDeferralShares(supabase, companyId),
        purchaseInvoicesByEntry(supabase, companyId, registration.vat_registration_id, on(purchaseAccounts)),
        invoicesRead,
        invoicesRead.then((read) => euBuyersByEntry(supabase, companyId, registration.country, on(euAccounts), read)),
      ])
  const read = new Map([...before.earlier, ...entries].map((entry) => [entry.id, entry]))
  const [earlierPurchases, older] = await Promise.all([
    purchaseInvoicesByEntry(supabase, companyId, registration.vat_registration_id, on(purchaseAccounts, before.earlier)),
    originalsOf(supabase, companyId, [...read.values()].filter((entry) => entry.reverses_id && !read.has(entry.reverses_id))),
  ])
  const originals = new Map([...older.values()].flat().map((original) => [original.id, original]))

  const asBooked = (entry: AccountLinesEntry): RegistrationEntry => {
    const lines = entry.lines.map((line) => ({
      account_number: line.account_number,
      debit_amount: Number(line.debit_amount) || 0,
      credit_amount: Number(line.credit_amount) || 0,
    }))
    return {
      journal_entry_id: entry.id,
      voucher_series: entry.voucher_series,
      voucher_number: entry.voucher_number,
      entry_date: entry.entry_date,
      description: entry.description ?? '',
      source_type: entry.source_type,
      reverses_id: entry.reverses_id,
      lines,
      // What the reading adds to the verifikat's own lines.
      deferred: readDeferredSaleLines(entry.id, lines, shares).slice(lines.length),
    }
  }
  const input: ClassifyInput = {
    currency: registration.currency,
    accounts: registration.accounts,
    entries: entries.map(asBooked),
    // Every opening balance of the company is named, the ones before the period too.
    leftOut,
    currencyLines,
    sales: documentsOf<SaleInvoice, SaleDocument>(invoices, saleDocument),
    purchases: documentsOf<PurchaseInvoice, PurchaseDocument>(new Map([...earlierPurchases, ...purchases]), purchaseDocument),
    buyers,
    otherVatSides,
    earlier: before.earlier.map(asBooked),
    vatBefore: before.vatBefore,
    filingEnds: filingEnds(assumedFiling(registration.country, period_type), addDaysIso(before.from, 1), end),
    olderStornos: new Map([...originals.values()].flatMap(({ id, reverses_id }) => (reverses_id ? [[id, reverses_id] as const] : []))),
    settledThen: new Map(),
  }
  const classification = classifyRegistrationEntries(input)
  // A storno takes back what the report of its original's period counted, or did not. That one can ask of an earlier period in turn.
  const asked = [...classification.askedOriginals].flatMap((id) => {
    const day = (read.get(id) ?? originals.get(id))?.entry_date
    return day && day < start ? [{ id, period: periodHolding(period_type, day) }] : []
  })
  if (asked.length === 0) return { entries, invoices, purchases, classification }
  const periods = [...new Map(asked.map(({ period }) => [period.start, period])).values()]
  const then = await mapWithConcurrency(periods, 2, (period) => {
    const reading = known.get(period.start) ?? readPeriod(supabase, companyId, registration, otherVatSides, period, known)
    known.set(period.start, reading)
    return reading
  })
  const settledThen = new Map(asked.map(({ id }) => [id, then.some((own) => own.classification.settling.has(id))]))
  return { entries, invoices, purchases, classification: classifyRegistrationEntries({ ...input, settledThen }) }
}

async function readReport(
  supabase: SupabaseClient,
  companyId: string,
  registration: VatRegistrationDto,
  otherVatSides: ReadonlyMap<string, 1 | -1>,
  period: Period,
): Promise<BuiltReport> {
  const [{ entries, invoices, purchases, classification }, ledger, documents] = await Promise.all([
    readPeriod(supabase, companyId, registration, otherVatSides, period),
    ledgerMovements(supabase, companyId, accountsRead(registration), period.start, period.end),
    documentsOfPeriod(supabase, companyId, registration.vat_registration_id, period),
  ])
  const withoutRate = new Set(classification.figures.filter((figure) => figure.own_rate === null).map((figure) => figure.voucher.journal_entry_id))
  const counted = new Set([...classification.figures.map((figure) => figure.voucher), ...classification.unplaced]
    .flatMap(({ journal_entry_id: id }) => [...(invoices.get(id) ?? []), ...(purchases.get(id) ?? [])])
    .map((document) => document.id))
  const [{ rates, days: rateDays }, missingDocuments] = await Promise.all([
    rateSourcesOf(supabase, companyId, registration.currency, entries.filter((entry) => withoutRate.has(entry.id)), invoices, purchases),
    documentsNotCounted(supabase, companyId, documents, counted, period),
  ])
  for (const figure of classification.figures) figure.own_rate ??= rates.get(figure.voucher.journal_entry_id) ?? null
  return buildVatRegistrationReport({
    registration: {
      vat_registration_id: registration.vat_registration_id,
      country: registration.country,
      vat_number: registration.vat_number,
      currency: registration.currency,
      valid_from: registration.valid_from,
      valid_to: registration.valid_to,
      archived: registration.archived,
    },
    period,
    accounts: registration.accounts,
    classification,
    rateDays,
    publishedRates: await publishedRates(registration.currency, datesWithoutRate(classification.figures, rateDays)),
    ledger,
    missingDocuments,
  })
}

/** The report with the verifikat behind every sum, for the Excel file. */
export async function loadVatRegistrationReport(
  ctx: OperationContext,
  input: VatRegistrationReportInput,
): Promise<ReadOutcome<BuiltReport>> {
  try {
    const registrations = await fetchVatRegistrations(ctx.supabase, ctx.companyId)
    const registration = registrations.find((candidate) => candidate.vat_registration_id === input.vat_registration_id)
    if (!registration) return { ok: false, code: 'VAT_REGISTRATION_NOT_FOUND' }

    const period_type = input.period_type ?? registrationPeriodType(registration.country)
    const last = PERIODS_PER_YEAR[period_type]
    if (input.period < 1 || input.period > last) {
      const sv = `Period ${input.period} finns inte: ange 1 till ${last} när redovisningen är ${{ monthly: 'månadsvis', quarterly: 'kvartalsvis', yearly: 'årsvis' }[period_type]}.`
      const en = `There is no period ${input.period}: give 1 to ${last} when period_type is ${period_type}.`
      return {
        ok: false,
        code: 'VALIDATION_ERROR',
        details: { field: 'period', message: en, issues: [{ field: 'period', message_sv: sv, message_en: en }] },
        messageSv: sv,
        messageEn: en,
      }
    }
    const otherVatSides = new Map(registrations
      .filter((other) => other !== registration)
      .flatMap((other) => other.accounts.filter((account) => isVatPurpose(account.purpose)).map((account) => [account.account_number, accountSide(account.purpose)] as const)))
    const { start, end } = calculatePeriodDates(period_type, input.year, input.period)
    const data = await readReport(ctx.supabase, ctx.companyId, registration, otherVatSides, {
      period_type, year: input.year, period: input.period, start, end,
    })
    return { ok: true, data }
  } catch (error) {
    ctx.log.error('vat registration report failed', error instanceof Error ? error : new Error(String(error)), {
      registrationId: input.vat_registration_id,
    })
    return { ok: false, code: 'VAT_REGISTRATION_REPORT_FAILED' }
  }
}

export async function vatRegistrationReport(
  ctx: OperationContext,
  input: VatRegistrationReportInput,
): Promise<ReadOutcome<VatRegistrationReport>> {
  const loaded = await loadVatRegistrationReport(ctx, input)
  return loaded.ok ? { ok: true, data: loaded.data.report } : loaded
}
