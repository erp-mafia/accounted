/**
 * The reads behind the byrå's key figures: what each client and each activity
 * gave per hour worked, how much of the worked time was for billing, and what
 * is left to invoice. For who invoicingScope() has let in, like the invoicing
 * itself: they are about the firm's prices.
 *
 * A person's internal hours are read as one sum of the whole firm's.
 */
import { resolveSekAmountOrNull } from '@/lib/bookkeeping/currency-utils'
import { addDaysIso, addMonthsIso, todayIsoStockholm } from '@/lib/dates/iso'
import { sumOre } from '@/lib/money'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { billableShare, sumHours } from '../hours'
import { clientKey, rebill } from './compute'
import {
  activitiesTogether,
  earnedByClient,
  earnedTogether,
  lowestFirst,
  type Earned,
  type EarnedActivity,
  type EarnedClient,
  type EarnedInvoice,
  type MonthPeriod,
  type WorkedHours,
} from './earned'
import { loadClientBases, loadFirmPrices, type AgreementRow, type InvoicingScope } from './load'

export interface EarnedClientRow extends EarnedClient {
  key: string
  company_id: string | null
  client_name: string
  agreement: AgreementRow | null
}

export interface ByraEarnings {
  /** The months counted: those asked for, from the first month the firm registered hours in. */
  period: MonthPeriod
  /** The clients with hours in the period, the lowest per hour first. */
  clients: EarnedClientRow[]
  activities: EarnedActivity[]
  /** The clients together, without those that lack a price. */
  total: Earned
  /** Hours worked for clients and in the firm, how many of them were for billing, and their share in percent. */
  time: { worked_hours: number; billable_hours: number; billable_share: number | null }
  /** On no invoice yet, through the last month that has ended. */
  to_invoice: { through: string; clients: number; hours: number; amount: number }
}

type WorkedRow = WorkedHours & { kind: string; company_id: string | null; client_name: string | null; invoice_id: string | null }

/** The period from the first month the firm registered hours in: a fixed price of the months before has no hours to stand against. */
async function sinceFirstHours(scope: InvoicingScope, period: MonthPeriod): Promise<MonthPeriod> {
  const { data, error } = await scope.service
    .from('byra_time_entries')
    .select('worked_on')
    .eq('team_id', scope.teamId)
    .eq('kind', 'client')
    .order('worked_on', { ascending: true })
    .limit(1)
  if (error) throw error
  const first = (data as Array<{ worked_on: string }>)[0]
  const month = first ? `${first.worked_on.slice(0, 7)}-01` : null
  return month && month > period.from && month <= period.to ? { ...period, from: month } : period
}

async function loadWorked(scope: InvoicingScope, period: MonthPeriod): Promise<WorkedRow[]> {
  return fetchAllRows<WorkedRow>(({ from, to }) =>
    scope.service
      .from('byra_time_entries')
      .select('id, kind, company_id, client_name, activity, worked_on, hours, billable_hours, invoice_id')
      .eq('team_id', scope.teamId)
      .in('kind', ['client', 'internal'])
      .gte('worked_on', period.from)
      .lte('worked_on', period.to)
      .order('worked_on', { ascending: true })
      .order('id', { ascending: true })
      .range(from, to),
  )
}

/** The invoices with the period's hours or fixed price on them, by client. */
async function loadInvoices(scope: InvoicingScope, period: MonthPeriod, worked: readonly WorkedRow[]): Promise<Map<string, EarnedInvoice[]>> {
  const { data: overlapping, error } = await scope.service
    .from('byra_billed_periods')
    .select('invoice_id')
    .eq('team_id', scope.teamId)
    .lte('period_start', period.to)
    .gte('period_end', period.from)
  if (error) throw error
  const ids = [...new Set([...worked.flatMap((row) => row.invoice_id ?? []), ...(overlapping as Array<{ invoice_id: string }>).map((row) => row.invoice_id)])]

  // All that is on them, also from other months: an invoice is split by the whole of it.
  const [invoices, hours, intervals] = await Promise.all([
    readInSlices<{ id: string; currency: string; exchange_rate: number | null; subtotal: number; subtotal_sek: number | null }>(ids, (slice) =>
      scope.service.from('invoices').select('id, currency, exchange_rate, subtotal, subtotal_sek').eq('company_id', scope.companyId).in('id', slice),
    ),
    readInSlices<{ invoice_id: string; company_id: string | null; client_name: string; activity: string | null; worked_on: string; billable_hours: number }>(ids, async (slice) => ({
      data: await fetchAllRows(({ from, to }) =>
        scope.service
          .from('byra_time_entries')
          .select('id, invoice_id, company_id, client_name, activity, worked_on, billable_hours')
          .eq('team_id', scope.teamId)
          .in('invoice_id', slice)
          .order('id', { ascending: true })
          .range(from, to),
      ),
      error: null,
    })),
    readInSlices<{ invoice_id: string; period_start: string; period_end: string; byra_client_agreements: { company_id: string | null; client_name: string } }>(ids, (slice) =>
      scope.service
        .from('byra_billed_periods')
        .select('invoice_id, period_start, period_end, byra_client_agreements!inner(company_id, client_name)')
        .eq('team_id', scope.teamId)
        .in('invoice_id', slice),
    ),
  ])
  for (const read of [invoices, hours, intervals]) if (read.error) throw read.error

  const byClient = new Map<string, EarnedInvoice[]>()
  for (const invoice of invoices.data) {
    const own = hours.data.filter((row) => row.invoice_id === invoice.id)
    const periods = intervals.data.filter((row) => row.invoice_id === invoice.id)
    // One invoice is one client's.
    const client = own[0] ?? periods[0]?.byra_client_agreements
    if (!client) continue
    byClient.set(clientKey(client), [
      ...(byClient.get(clientKey(client)) ?? []),
      {
        amount: resolveSekAmountOrNull(invoice.subtotal, invoice.subtotal_sek, invoice.currency, invoice.exchange_rate),
        hours: own,
        intervals: periods.map((row) => ({ start: row.period_start, end: row.period_end })),
      },
    ])
  }
  return byClient
}

export async function loadByraEarnings(scope: InvoicingScope, asked: MonthPeriod): Promise<ByraEarnings> {
  const lastMonth = addDaysIso(`${todayIsoStockholm().slice(0, 7)}-01`, -1)
  const period = await sinceFirstHours(scope, asked)
  const worked = await loadWorked(scope, period)
  // The firm does not invoice itself.
  const forClients = worked.filter((row): row is WorkedRow & { client_name: string } => row.kind === 'client' && row.company_id !== scope.companyId)
  const ofClient = new Map<string, WorkedRow[]>()
  for (const row of forClients) ofClient.set(clientKey(row), [...(ofClient.get(clientKey(row)) ?? []), row])

  // An interval the period ends in can go on for most of a year.
  const furthest = [addMonthsIso(period.to, 12), lastMonth].sort().at(-1)!
  const [prices, bases, invoices] = await Promise.all([loadFirmPrices(scope), loadClientBases(scope, furthest, forClients), loadInvoices(scope, period, worked)])

  const clients = bases
    .flatMap(({ key, company_id, client_name, agreement, basis, entries }): EarnedClientRow[] => {
      const own = ofClient.get(key)
      if (!own) return []
      return [{ key, company_id, client_name, agreement, ...earnedByClient({ basis, entries, invoices: invoices.get(key) ?? [], worked: own }, prices, period) }]
    })
    .sort((a, b) => lowestFirst(a, b) || a.client_name.localeCompare(b.client_name, 'sv'))
  const workedHours = sumHours(worked.map((row) => row.hours))
  const billableHours = sumHours(forClients.map((row) => row.billable_hours))
  const open = bases.map((client) => rebill(client, prices, { through: lastMonth, groupBy: 'activity' })).filter((bill) => bill.lines.length > 0 || bill.unpriced.length > 0)
  return {
    period,
    clients,
    activities: activitiesTogether(clients).sort(lowestFirst),
    total: earnedTogether(clients),
    time: { worked_hours: workedHours, billable_hours: billableHours, billable_share: billableShare(billableHours, workedHours) },
    to_invoice: { through: lastMonth, clients: open.length, hours: sumHours(open.map((bill) => bill.hours)), amount: sumOre(open.map((bill) => bill.amount)) },
  }
}
