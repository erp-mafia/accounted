/**
 * What the page Fakturera tid shows: what is to be invoiced through the end of
 * a month, the invoices made of hours, and what every client pays. Before the
 * firm has chosen the company it invoices from, the companies to choose among.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { resolvePersonNames } from '@/lib/attribution/person-names'
import { isBookkeepingWriterRole } from '@/lib/auth/invoicer-role'
import { getByraMembership } from '@/lib/clients/fetch-client-overview'
import { ofLiveCompanies } from '@/lib/company/live-company'
import { fetchCompanySettingsNames } from '@/lib/company/settings-names'
import { addDaysIso, addMonthsIso, todayIsoStockholm } from '@/lib/dates/iso'
import { isSaneDateString } from '@/lib/invariants/iso-date'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { managesByra } from '../../access-model'
import { sumHours } from '../hours'
import { isTimeRegisterMissing } from '../load'
import type { TimeRefusal } from '../write'
import { clientKey, type FirmPrices } from './compute'
import {
  invoicingScope,
  loadAgreements,
  loadCustomers,
  loadTimeInvoicing,
  readInvoicingSettings,
  type AgreementRow,
  type InvoicingClient,
  type InvoicingCustomer,
  type InvoicingScope,
  type TimeInvoicingSettings,
} from './load'

/** The invoices the page lists, newest first. Older ones are in the company's own list. */
const INVOICES_SHOWN = 100

export interface AgreementListRow {
  key: string
  company_id: string | null
  client_name: string
  agreement: AgreementRow | null
}

/** An invoice of hours, as its row and its status need it. */
export interface InvoicedRow {
  id: string
  invoice_number: string | null
  invoice_date: string
  due_date: string | null
  paid_at: string | null
  status: string
  document_type: string | null
  subtotal: number
  remaining_amount: number | null
  customer_name: string
  hours: number
}

export interface TimeInvoicingReady {
  clients: InvoicingClient[]
  prices: FirmPrices
  agreements: AgreementListRow[]
  invoiced: InvoicedRow[]
  customers: InvoicingCustomer[]
  personNames: Map<string, string>
}

export interface TimeInvoicingPageData {
  today: string
  /** The last day whose hours are shown: always the last of a month. */
  through: string
  isThisMonth: boolean
  /** The companies the firm may invoice from: those the person keeps the books of, the firm's clients last. */
  companies: Array<{ id: string; name: string; isClient: boolean }>
  settings: TimeInvoicingSettings | null
  /** Null before a company is chosen, or when `refusal` says why the person is not let in. */
  ready: TimeInvoicingReady | null
  refusal: TimeRefusal | null
}

const monthEnd = (day: string): string => addDaysIso(addMonthsIso(`${day.slice(0, 7)}-01`, 1), -1)

async function loadCompanies(supabase: SupabaseClient, userId: string, teamId: string): Promise<TimeInvoicingPageData['companies']> {
  const rows = await fetchAllRows<{ role: string; companies: unknown }>(({ from, to }) =>
    ofLiveCompanies(
      supabase.from('company_members').select('role, companies!inner(id, name, team_id, archived_at)').eq('user_id', userId).order('company_id', { ascending: true }),
    ).range(from, to),
  )
  // To one, so an object (supabase-js types every embed as a list).
  const own = rows.filter((row) => isBookkeepingWriterRole(row.role)).map((row) => row.companies as { id: string; name: string; team_id: string | null })
  const names = new Map((await fetchCompanySettingsNames(supabase, own.map((company) => company.id))).map((row) => [row.company_id, row.company_name]))
  return own
    .map((company) => ({ id: company.id, name: names.get(company.id) || company.name, isClient: company.team_id === teamId }))
    .sort((a, b) => Number(a.isClient) - Number(b.isClient) || a.name.localeCompare(b.name, 'sv'))
}

/** Every client with what it pays: the firm's live clients, and those outside Accounted that have an agreement or hours. */
async function loadAgreementList(scope: InvoicingScope, agreements: readonly AgreementRow[], clients: readonly InvoicingClient[]): Promise<AgreementListRow[]> {
  const companies = await fetchAllRows<{ id: string; name: string }>(({ from, to }) =>
    scope.service
      .from('companies')
      .select('id, name')
      .eq('team_id', scope.teamId)
      .neq('id', scope.companyId)
      .is('archived_at', null)
      .order('id', { ascending: true })
      .range(from, to),
  )
  const names = new Map((await fetchCompanySettingsNames(scope.service, companies.map((company) => company.id))).map((row) => [row.company_id, row.company_name]))
  const rows = new Map<string, AgreementListRow>()
  for (const { id, name } of companies) rows.set(clientKey({ company_id: id }), { key: clientKey({ company_id: id }), company_id: id, client_name: names.get(id) || name, agreement: null })
  for (const { key, company_id, client_name } of clients) if (!rows.has(key)) rows.set(key, { key, company_id, client_name, agreement: null })
  for (const agreement of agreements) {
    const key = clientKey(agreement)
    rows.set(key, { key, company_id: agreement.company_id, client_name: rows.get(key)?.client_name ?? agreement.client_name, agreement })
  }
  return [...rows.values()].sort((a, b) => a.client_name.localeCompare(b.client_name, 'sv'))
}

async function loadInvoiced(scope: InvoicingScope): Promise<InvoicedRow[]> {
  // Two reads, for an invoice of a fixed price alone has intervals and no hours. Most invoices of hours are in one of them only.
  const [withHours, withIntervals] = await Promise.all([
    scope.service
      .from('invoices')
      .select('id, invoice_number, invoice_date, due_date, paid_at, status, document_type, subtotal, remaining_amount, customers(name), byra_time_entries!inner(billable_hours)')
      .eq('company_id', scope.companyId)
      .order('invoice_date', { ascending: false })
      .order('id', { ascending: true })
      .limit(INVOICES_SHOWN),
    scope.service
      .from('invoices')
      .select('id, invoice_number, invoice_date, due_date, paid_at, status, document_type, subtotal, remaining_amount, customers(name), byra_billed_periods!inner(id)')
      .eq('company_id', scope.companyId)
      .order('invoice_date', { ascending: false })
      .order('id', { ascending: true })
      .limit(INVOICES_SHOWN),
  ])
  if (withHours.error) throw withHours.error
  if (withIntervals.error) throw withIntervals.error
  type Row = Omit<InvoicedRow, 'customer_name' | 'hours'> & { customers: { name: string } | null; byra_time_entries?: Array<{ billable_hours: number }> }
  // The read with hours last: an invoice in both keeps its hours.
  const rows = new Map([...withIntervals.data, ...withHours.data].map((row) => [row.id as string, row as unknown as Row]))
  return [...rows.values()]
    .sort((a, b) => b.invoice_date.localeCompare(a.invoice_date) || a.id.localeCompare(b.id))
    .slice(0, INVOICES_SHOWN)
    .map((invoice) => ({
      id: invoice.id,
      invoice_number: invoice.invoice_number,
      invoice_date: invoice.invoice_date,
      due_date: invoice.due_date,
      paid_at: invoice.paid_at,
      status: invoice.status,
      document_type: invoice.document_type,
      subtotal: Number(invoice.subtotal),
      remaining_amount: invoice.remaining_amount === null ? null : Number(invoice.remaining_amount),
      customer_name: invoice.customers?.name ?? '',
      hours: sumHours((invoice.byra_time_entries ?? []).map((entry) => entry.billable_hours)),
    }))
}

/** Something the firm can act on, not only hours that wait for their month to end. */
const hasWork = (clients: readonly InvoicingClient[]) => clients.some((client) => client.bill.lines.length > 0 || client.bill.unpriced.length > 0)

/** Null when the person is no owner or admin of a byrå team. */
export async function loadTimeInvoicingPage(
  supabase: SupabaseClient,
  service: SupabaseClient,
  userId: string,
  options: { month?: string | null } = {},
): Promise<TimeInvoicingPageData | null> {
  const membership = await getByraMembership(supabase, userId)
  if (!membership || !managesByra(membership.role)) return null
  const today = todayIsoStockholm()
  const thisMonth = monthEnd(today)
  const askedFor = options.month && isSaneDateString(`${options.month}-01`) ? monthEnd(`${options.month}-01`) : null
  // A month to come has no hours yet.
  const asked = askedFor && askedFor > thisMonth ? thisMonth : askedFor
  const page = (over: Partial<TimeInvoicingPageData>): TimeInvoicingPageData => {
    const through = over.through ?? asked ?? thisMonth
    return { today, companies: [], settings: null, ready: null, refusal: null, ...over, through, isThisMonth: through === thisMonth }
  }

  const [companies, settings] = await Promise.all([
    loadCompanies(supabase, userId, membership.teamId),
    readInvoicingSettings(service, membership.teamId).catch((error: unknown) => {
      if (isTimeRegisterMissing(error)) return null
      throw error
    }),
  ])
  if (!settings) return page({ companies })
  const scope = await invoicingScope(service, { teamId: membership.teamId, userId, manages: true })
  if (!scope.ok) return page({ companies, settings, refusal: scope })

  // The month that has ended is what there is to invoice; with nothing left of it, the current one.
  const lastMonth = addDaysIso(`${today.slice(0, 7)}-01`, -1)
  const load = async (through: string) => ({ through, billing: await loadTimeInvoicing(scope.data, through) })
  let shown = await load(asked ?? lastMonth)
  if (!asked && !hasWork(shown.billing.clients)) shown = await load(thisMonth)

  const { clients, prices } = shown.billing
  const [agreements, invoiced, customers, personNames] = await Promise.all([
    loadAgreements(scope.data).then((rows) => loadAgreementList(scope.data, rows, clients)),
    loadInvoiced(scope.data),
    loadCustomers(scope.data),
    resolvePersonNames(service, clients.flatMap((client) => client.entries.map((entry) => entry.user_id))),
  ])
  return page({ through: shown.through, companies, settings, ready: { clients, prices, agreements, invoiced, customers, personNames } })
}
