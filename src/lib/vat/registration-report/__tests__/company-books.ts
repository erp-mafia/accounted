import { roundOre, sumOre } from '@/lib/money'
import {
  BUYERS,
  CUSTOMER_INVOICES,
  NL_ACCOUNTS,
  NL_REGISTRATION,
  PUBLISHED_SEK_PER_EUR,
  SUPPLIER_INVOICES,
  VOUCHERS,
  type CompanyLine,
} from '@/tests/fixtures/vat-registration-company'
import { calculatePeriodDates } from '@/lib/reports/period-dates'
import { isFixedAssetAccount } from '@/lib/vat/vat-registration-rules'
import type { MomsPeriod } from '@/types'
import {
  classifyRegistrationEntries,
  type ClassifyInput,
  type CurrencyLine,
  type EuBuyer,
  type PurchaseDocument,
  type SaleDocument,
} from '../classify'
import { accountSide, isVatPurpose, type RegistrationEntry } from '../movement'
import { filingEnds } from '../period'
import { buildVatRegistrationReport, type BuiltReport, type MissingDocuments } from '../report'

/** The books of a company as the pure part of the report reads them, for the unit tests: no database. */

export interface Books extends ClassifyInput {
  ledger: Map<string, number>
}

export function entry(
  id: string,
  date: string,
  lines: CompanyLine[],
  extra: Partial<RegistrationEntry> = {},
): RegistrationEntry & { labels: CurrencyLine[] } {
  return {
    journal_entry_id: id,
    voucher_series: 'A',
    voucher_number: 1,
    entry_date: date,
    description: id,
    source_type: 'manual',
    reverses_id: null,
    lines: lines.map((line) => ({ account_number: line.account, debit_amount: line.debit ?? 0, credit_amount: line.credit ?? 0 })),
    labels: lines.filter((line) => line.currency).map((line) => ({
      currency: line.currency!,
      amount_in_currency: line.amount ?? null,
      exchange_rate: line.rate ?? null,
      debit_amount: line.debit ?? 0,
      credit_amount: line.credit ?? 0,
    })),
    ...extra,
  }
}

/** Two that settle VAT: one straight against the bank, which only its amount says, and one on the settlement account. */
export const settledTwice = () => reportOf(books([
  entry('bank', '2026-08-10', [{ account: '2680', debit: 210 }, { account: '1930', credit: 210 }]),
  entry('account', '2026-08-11', [{ account: '2683', debit: 50 }, { account: '2682', credit: 50 }]),
], { held: { 2680: 210, 2682: 50 } })).report.settlements

/** What is paid for the rows of a supplier invoice. */
export const totalOfRows = (rows: PurchaseDocument['rows']): number => sumOre(rows.flatMap(({ net, vat }) => [net, vat]))

export const mirrored = (lines: CompanyLine[]): CompanyLine[] =>
  lines.map(({ debit, credit, ...line }) => ({ ...line, debit: credit, credit: debit }))

export function books(
  entries: ReadonlyArray<RegistrationEntry & { labels: CurrencyLine[] }>,
  extra: Partial<Pick<ClassifyInput, 'accounts' | 'currency' | 'otherVatSides' | 'filingEnds'>> & {
    /** Whether verifikat of earlier periods settled VAT, by id. */
    settledThen?: Record<string, boolean>
    /** What each VAT account held before the first of the earlier verifikat; without any, when the period began. */
    held?: Record<string, number>
    /** The verifikat of the filing period before. */
    earlier?: ReadonlyArray<RegistrationEntry>
    sales?: Record<string, SaleDocument>
    purchases?: Record<string, PurchaseDocument>
    buyers?: Record<string, EuBuyer>
    leftOut?: ClassifyInput['leftOut']
  } = {},
): Books {
  const accounts = extra.accounts ?? NL_ACCOUNTS.map((account) => ({ ...account, account_name: account.account_number }))
  const ledger = new Map<string, number>()
  for (const { lines } of entries) {
    for (const line of lines) {
      const moved = Number(line.debit_amount) - Number(line.credit_amount)
      ledger.set(line.account_number, roundOre((ledger.get(line.account_number) ?? 0) + moved))
    }
  }
  const own = new Set(accounts.map((account) => account.account_number))
  return {
    currency: extra.currency ?? 'EUR',
    accounts,
    // As the loader reads them: only verifikat with a line on one of the accounts.
    entries: entries.filter(({ lines }) => lines.some((line) => own.has(line.account_number))),
    earlier: extra.earlier ?? [],
    leftOut: extra.leftOut ?? new Map(),
    currencyLines: new Map(entries.map(({ journal_entry_id, labels }) => [journal_entry_id, labels])),
    sales: new Map(Object.entries(extra.sales ?? {})),
    purchases: new Map(Object.entries(extra.purchases ?? {})),
    buyers: new Map(Object.entries(extra.buyers ?? {})),
    otherVatSides: extra.otherVatSides ?? new Map(),
    vatBefore: new Map(Object.entries(extra.held ?? {})),
    // The third quarter of 2026, as reportOf has it.
    filingEnds: extra.filingEnds ?? ['2026-09-30'],
    olderStornos: new Map(),
    settledThen: new Map(Object.entries(extra.settledThen ?? {})),
    ledger,
  }
}

export function reportOf(
  input: Books,
  options: {
    country?: string
    period?: [MomsPeriod, number, number]
    published?: Record<string, number>
    rateDays?: Record<string, string>
    held?: { from?: string; to?: string }
    missing?: Partial<MissingDocuments>
  } = {},
): BuiltReport {
  const [period_type, year, period] = options.period ?? ['quarterly', 2026, 3]
  return buildVatRegistrationReport({
    registration: {
      vat_registration_id: 'registration-1',
      country: options.country ?? 'NL',
      vat_number: NL_REGISTRATION.vat_number,
      currency: input.currency,
      valid_from: options.held?.from ?? null,
      valid_to: options.held?.to ?? null,
      archived: false,
    },
    period: { period_type, year, period, ...calculatePeriodDates(period_type, year, period) },
    accounts: input.accounts,
    classification: classifyRegistrationEntries(input),
    rateDays: new Map(Object.entries(options.rateDays ?? {})),
    publishedRates: { source: 'ecb', byDate: new Map(Object.entries(options.published ?? {})) },
    ledger: input.ledger,
    missingDocuments: { unbooked: [], elsewhere: [], otherPeriod: [], ...options.missing },
  })
}

/** The hand-made company's books in a period: every verifikat and storno dated in it, the Swedish ones too. */
export function companyBooks(period: [MomsPeriod, number, number], pick: (key: string) => boolean = () => true): Books {
  const { start, end } = calculatePeriodDates(...period)
  const bookedBy = (voucher: (typeof VOUCHERS)[number]) => {
    const booked = entry(voucher.key, voucher.date, voucher.lines, { source_type: voucher.source_type, description: voucher.text })
    if (!voucher.storno_on) return [booked]
    return [booked, entry(`${voucher.key}-storno`, voucher.storno_on, mirrored(voucher.lines), { source_type: 'storno', reverses_id: voucher.key })]
  }
  const all = VOUCHERS.filter((voucher) => pick(voucher.key)).flatMap(bookedBy)
  // What the VAT accounts held when the period began, whatever is picked from it.
  const sides = new Map<string, 1 | -1>(NL_ACCOUNTS.filter(({ purpose }) => isVatPurpose(purpose)).map(({ account_number, purpose }) => [account_number, accountSide(purpose)]))
  const held: Record<string, number> = {}
  for (const { lines } of VOUCHERS.flatMap(bookedBy).filter(({ entry_date }) => entry_date < start)) {
    for (const { account_number, debit_amount, credit_amount } of lines) {
      const side = sides.get(account_number)
      if (side) held[account_number] = roundOre((held[account_number] ?? 0) + side * (Number(credit_amount) - Number(debit_amount)))
    }
  }
  const documentOf = new Map(VOUCHERS.map((voucher) => [voucher.key, voucher.document]))
  const sales: Record<string, SaleDocument> = {}
  const purchases: Record<string, PurchaseDocument> = {}
  const buyers: Record<string, EuBuyer> = {}
  for (const { journal_entry_id } of all) {
    const key = documentOf.get(journal_entry_id.replace(/-storno$/, ''))
    const purchase = SUPPLIER_INVOICES.find((invoice) => invoice.key === key)
    if (purchase) {
      const rows = purchase.items.map((item) => ({
        net: item.net,
        vat: item.vat,
        rate: (item.reverse_charge_rate ?? item.vat_rate) * 100,
        fixed_asset: isFixedAssetAccount(item.account),
      }))
      purchases[journal_entry_id] = {
        purchase: purchase.registration_purchase,
        is_credit_note: purchase.credit_note ?? false,
        currency: purchase.currency,
        exchange_rate: purchase.exchange_rate,
        total: totalOfRows(rows),
        rows,
      }
    }
    const sale = CUSTOMER_INVOICES.find((invoice) => invoice.key === key)
    if (sale) {
      sales[journal_entry_id] = { currency: sale.currency, exchange_rate: sale.exchange_rate, rows: sale.items.length }
      const buyer = BUYERS[sale.buyer]
      buyers[journal_entry_id] = { customer_id: sale.buyer, name: buyer.name, vat_number: buyer.vat_number, problem: buyer.vat_number ? null : 'missing' }
    }
  }
  return books(all.filter((candidate) => candidate.entry_date >= start && candidate.entry_date <= end), { held, sales, purchases, buyers, filingEnds: filingEnds('quarterly', start, end) })
}

export const PUBLISHED = PUBLISHED_SEK_PER_EUR
