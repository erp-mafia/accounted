/**
 * What a client's own books say that a byrå should weigh in its kundkännedom:
 * how much went into the till and how much of the sales went abroad. A
 * cash-intensive business is one of the circumstances the act names for a
 * higher risk (Lag 2017:630 2 kap. 5 § 2), and the registers know nothing of
 * it. Facts for the byrå to weigh, never a risk level.
 *
 * Read from the trial balance of one fiscal year, so the sums are the ones the
 * client's own reports show. What goes into the till is every debit on the
 * cash accounts: a cash withdrawal put in the till counts, and so does an entry
 * reversed later. Foreign currency is left out on purpose: a payment abroad
 * from an account in kronor stands in kronor, so the books cannot say there is
 * none.
 *
 * Service role: the caller has cleared the client.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { isKassaAccount } from '@/lib/bookkeeping/bas-data/kassa-accounts'
import { accountRutaFor } from '@/lib/bookkeeping/import-vat-base'
import { roundOre } from '@/lib/money'
import { inAccountRanges, NETTOOMSATTNING_RANGES } from '@/lib/reports/income-definitions'
import { generateTrialBalance } from '@/lib/reports/trial-balance'
import { fetchDynamicVatAccounts } from '@/lib/reports/vat-revenue-accounts'
import type { TrialBalanceRow, VatDeclarationRutor } from '@/types'
import type { KycBooks } from './kyc-fields'

/** A year younger than this says too little: the one before it is read instead. */
const YEAR_SAYS_ENOUGH_MONTHS = 6

/** The rutor of sales abroad: goods to the EU and outside it, triangulation, services to the EU and outside it. */
const ABROAD_RUTOR: ReadonlySet<keyof VatDeclarationRutor> = new Set(['ruta35', 'ruta36', 'ruta38', 'ruta39', 'ruta40'])

interface Year {
  id: string
  period_start: string
  period_end: string
}

/** The fiscal year to read, from the started ones, newest first: the newest, or the one before while it is young. */
export function yearToRead(started: readonly Year[], today: string): Year | null {
  const [newest, before] = started
  if (!newest) return null
  const enough = new Date(`${newest.period_start}T00:00:00Z`)
  enough.setUTCMonth(enough.getUTCMonth() + YEAR_SAYS_ENOUGH_MONTHS)
  return before && today < enough.toISOString().slice(0, 10) ? before : newest
}

/** The year's figures from its trial balance, or null when nothing was sold and nothing went into the till. */
export function booksFacts(
  rows: readonly Pick<TrialBalanceRow, 'account_number' | 'period_debit' | 'period_credit'>[],
  rutaOf: (account: string) => keyof VatDeclarationRutor | null,
): Pick<KycBooks, 'sales' | 'sales_abroad' | 'cash_in'> | null {
  let sales = 0
  let abroad = 0
  let cashIn = 0
  for (const row of rows) {
    if (isKassaAccount(row.account_number)) cashIn += row.period_debit
    if (!inAccountRanges(row.account_number, NETTOOMSATTNING_RANGES)) continue
    const sold = row.period_credit - row.period_debit
    sales += sold
    const ruta = rutaOf(row.account_number)
    if (ruta && ABROAD_RUTOR.has(ruta)) abroad += sold
  }
  if (roundOre(sales) === 0 && roundOre(cashIn) === 0) return null
  return { sales: roundOre(sales), sales_abroad: roundOre(abroad), cash_in: roundOre(cashIn) }
}

/** The client's books for its kundkännedom; null when there is nothing booked to say anything from. A failed read throws. */
export async function loadClientBooks(service: SupabaseClient, companyId: string, today: string): Promise<KycBooks | null> {
  const { data, error } = await service
    .from('fiscal_periods')
    .select('id, period_start, period_end')
    .eq('company_id', companyId)
    .lte('period_start', today)
    .order('period_start', { ascending: false })
    .limit(2)
  if (error) throw new Error(`fiscal_periods read failed: ${error.message}`)
  const year = yearToRead((data ?? []) as Year[], today)
  if (!year) return null
  const [balance, dynamic] = await Promise.all([
    // Labels are not read: the chart stays out.
    generateTrialBalance(service, companyId, year.id, { closingEntry: 'exclude-all-year-end', chart: [] }),
    fetchDynamicVatAccounts(service, companyId),
  ])
  const facts = booksFacts(balance.rows, accountRutaFor(dynamic))
  return facts && { ...facts, from: year.period_start, to: year.period_end < today ? year.period_end : today }
}
