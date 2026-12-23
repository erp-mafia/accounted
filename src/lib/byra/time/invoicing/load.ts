/**
 * What the byrå's clients are to be invoiced: per client the agreement, the
 * hours on no invoice yet, the customer card in the firm's own company, and
 * the bill compute.ts makes of them.
 *
 * Read on the service role, for a person invoicingScope() has let in: an owner
 * or admin of the team who also keeps the books of the company the firm
 * invoices from. Prices and the firm's customers are for them alone.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { isBookkeepingWriterRole } from '@/lib/auth/invoicer-role'
import { getCompanyRole } from '@/lib/auth/require-write'
import { effectiveOrgNumber } from '@/lib/company/org-number'
import { partyOrgKey } from '@/lib/invariants/org-number'
import { isHourUnit } from '@/lib/invoices/editor/rows'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { timeRefusal, type TimeResult } from '../write'
import {
  activityKey,
  clientKey,
  intervalOf,
  rebill,
  type AgreementTerms,
  type BillBasis,
  type BilledInterval,
  type ClientBill,
  type FirmPrices,
  type HourArticle,
  type UnbilledHours,
} from './compute'

export interface InvoicingScope {
  service: SupabaseClient
  teamId: string
  userId: string
  /** The company the firm invoices from. */
  companyId: string
  defaultHourlyRate: number | null
}

export interface TimeInvoicingSettings {
  company_id: string
  default_hourly_rate: number | null
}

/** A row of public.byra_client_agreements. */
export interface AgreementRow extends AgreementTerms {
  id: string
  company_id: string | null
  client_name: string
  customer_id: string | null
}

const AGREEMENT_COLUMNS =
  'id, company_id, client_name, customer_id, model, hourly_rate, fixed_price, billing_interval, included_hours, activity_prices, starts_on'

export interface InvoicingEntry extends UnbilledHours {
  company_id: string | null
  client_name: string
  note: string | null
  hours: number
  /** Sent back to byra_time_bill(), which refuses hours changed since. */
  updated_at: string
}

export interface InvoicingCustomer {
  id: string
  name: string
  org_number: string | null
  language: string | null
}

export interface InvoicingClient {
  /** The client's id, or its name for a customer outside Accounted: clientKey(). */
  key: string
  company_id: string | null
  client_name: string
  agreement: AgreementRow | null
  /** The interval a fixed price was last billed for, when one was. */
  billed_through: string | null
  /** The customer card the invoice is made out to; null when the firm has none for the client yet. */
  customer: InvoicingCustomer | null
  /** Whether a card can be made from the client company's own details. */
  customer_can_be_created: boolean
  entries: InvoicingEntry[]
  /** What the bill is worked out from beside the hours, so the review can work it out again for some of them. */
  basis: BillBasis
  bill: ClientBill
}

export interface TimeInvoicing {
  clients: InvoicingClient[]
  prices: FirmPrices
}

export async function readInvoicingSettings(service: SupabaseClient, teamId: string): Promise<TimeInvoicingSettings | null> {
  const { data, error } = await service.from('byra_invoicing').select('company_id, default_hourly_rate').eq('team_id', teamId).maybeSingle()
  if (error) throw error
  return data as TimeInvoicingSettings | null
}

export const MANAGERS_ONLY = timeRefusal(
  'FORBIDDEN',
  'Avtal och fakturering av byråns tid är för byråns ägare och administratörer.',
  "Agreements and invoicing of the firm's hours are for its owners and admins.",
)

/** Lets a person in to the firm's prices and invoicing, or says why not. */
export async function invoicingScope(
  service: SupabaseClient,
  person: { teamId: string; userId: string; manages: boolean },
): Promise<TimeResult<InvoicingScope>> {
  if (!person.manages) return MANAGERS_ONLY
  const settings = await readInvoicingSettings(service, person.teamId)
  if (!settings) {
    return timeRefusal(
      'NOT_FOUND',
      'Välj först vilket företag byrån fakturerar från, under Tid och Fakturera tid.',
      "The firm has not chosen the company it invoices from. An owner or admin does it once in the app: Tid, then Fakturera tid.",
      { reason: 'invoicing_not_set_up' },
    )
  }
  const role = await getCompanyRole(service, person.userId, { companyId: settings.company_id })
  if (!role.ok || !isBookkeepingWriterRole(role.role)) {
    return timeRefusal(
      'FORBIDDEN',
      'Du behöver kunna bokföra i företaget byrån fakturerar från.',
      'You need to be able to write in the company the firm invoices from.',
      { reason: 'no_access_to_invoicing_company' },
    )
  }
  return {
    ok: true,
    data: { service, teamId: person.teamId, userId: person.userId, companyId: settings.company_id, defaultHourlyRate: settings.default_hourly_rate },
  }
}

/** The firm's articles priced by the hour in SEK, by the activity they are named as. */
export async function loadFirmPrices(scope: InvoicingScope): Promise<FirmPrices> {
  const rows = await fetchAllRows<{ id: string; name: string; type: string | null; unit: string | null; price_excl_vat: number; vat_rate: number; revenue_account: string | null }>(
    ({ from, to }) =>
      scope.service
        .from('articles')
        .select('id, name, type, unit, price_excl_vat, vat_rate, revenue_account')
        .eq('company_id', scope.companyId)
        .eq('active', true)
        .eq('currency', 'SEK')
        .gt('price_excl_vat', 0)
        .order('id', { ascending: true })
        .range(from, to),
  )
  const articles = new Map<string, HourArticle>()
  for (const row of rows) {
    // An article sold by the piece ("Bokslut", 12 000 kr) is no hourly price.
    if (!isHourUnit(row.unit) || articles.has(activityKey(row.name))) continue
    articles.set(activityKey(row.name), {
      id: row.id,
      type: row.type,
      name: row.name,
      hourly_rate: Number(row.price_excl_vat),
      vat_rate: Number(row.vat_rate),
      revenue_account: row.revenue_account,
    })
  }
  return { articles, default_hourly_rate: scope.defaultHourlyRate }
}

export async function loadAgreements(scope: InvoicingScope): Promise<AgreementRow[]> {
  return fetchAllRows<AgreementRow>(({ from, to }) =>
    scope.service
      .from('byra_client_agreements')
      .select(AGREEMENT_COLUMNS)
      .eq('team_id', scope.teamId)
      .order('client_name', { ascending: true })
      .order('id', { ascending: true })
      .range(from, to),
  )
}

export interface ClientFacts {
  id: string
  name: string
  org_number: string | null
  settings: Record<string, string | null> | null
}

/** The details of the live clients among the companies, for the match to a customer card and for making one. */
export async function loadClientFacts(scope: InvoicingScope, companyIds: readonly string[]): Promise<Map<string, ClientFacts>> {
  const [companies, settings] = await Promise.all([
    readInSlices<{ id: string; name: string; org_number: string | null }>(companyIds, (slice) =>
      // A company that has left the firm keeps its details to itself: its hours carry the name.
      scope.service.from('companies').select('id, name, org_number').eq('team_id', scope.teamId).is('archived_at', null).in('id', slice),
    ),
    readInSlices<Record<string, string | null> & { company_id: string }>(companyIds, (slice) =>
      scope.service
        .from('company_settings')
        .select('company_id, company_name, org_number, vat_number, address_line1, address_line2, postal_code, city, country, email')
        .in('company_id', slice),
    ),
  ])
  if (companies.error) throw companies.error
  if (settings.error) throw settings.error
  const settingsOf = new Map(settings.data.map((row) => [row.company_id, row]))
  return new Map(
    companies.data.map((company) => {
      const own = settingsOf.get(company.id) ?? null
      return [
        company.id,
        { id: company.id, name: own?.company_name?.trim() || company.name, org_number: effectiveOrgNumber(own?.org_number, company.org_number), settings: own },
      ]
    }),
  )
}

/** Finds the customer card of a client: the one chosen, else by organisation number, else by the exact name. */
function customerFinder(customers: readonly InvoicingCustomer[]) {
  const byId = new Map(customers.map((customer) => [customer.id, customer]))
  const byOrg = new Map<string, InvoicingCustomer>()
  const byName = new Map<string, InvoicingCustomer>()
  const nameKey = (name: string) => name.trim().toLocaleLowerCase('sv')
  for (const customer of customers) {
    const org = partyOrgKey(customer.org_number)
    if (org && !byOrg.has(org)) byOrg.set(org, customer)
    if (!byName.has(nameKey(customer.name))) byName.set(nameKey(customer.name), customer)
  }
  return (client: { chosen: string | null; org_number: string | null; name: string }): InvoicingCustomer | null => {
    const chosen = client.chosen ? byId.get(client.chosen) : undefined
    if (chosen) return chosen
    const org = partyOrgKey(client.org_number)
    const match = org ? byOrg.get(org) : undefined
    if (match) return match
    const named = byName.get(nameKey(client.name))
    // The same name with another organisation number is another company.
    return named && !(org && partyOrgKey(named.org_number)) ? named : null
  }
}

export async function loadCustomers(scope: InvoicingScope): Promise<InvoicingCustomer[]> {
  return fetchAllRows<InvoicingCustomer>(({ from, to }) =>
    scope.service
      .from('customers')
      .select('id, name, org_number, language')
      .eq('company_id', scope.companyId)
      .is('archived_at', null)
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .range(from, to),
  )
}

/** Client hours to bill on no invoice yet, worked by `through`. */
async function loadUnbilled(scope: InvoicingScope, through: string): Promise<InvoicingEntry[]> {
  const rows = await fetchAllRows<InvoicingEntry>(({ from, to }) =>
    scope.service
      .from('byra_time_entries')
      .select('id, user_id, company_id, client_name, activity, worked_on, hours, billable_hours, note, updated_at')
      .eq('team_id', scope.teamId)
      .eq('kind', 'client')
      .is('invoice_id', null)
      .gt('billable_hours', 0)
      .lte('worked_on', through)
      .order('worked_on', { ascending: true })
      .order('id', { ascending: true })
      .range(from, to),
  )
  // The firm does not invoice itself.
  return rows.filter((row) => row.company_id !== scope.companyId)
}

/** For capped agreements: hours already on an invoice in the intervals the unbilled hours fall in. */
async function loadBilledHours(scope: InvoicingScope, agreements: readonly AgreementRow[], unbilled: ReadonlyMap<string, InvoicingEntry[]>) {
  const from = agreements
    .filter((agreement) => agreement.model === 'capped')
    .flatMap((agreement) => (unbilled.get(clientKey(agreement)) ?? []).slice(0, 1).flatMap((entry) => intervalOf(agreement, entry.worked_on)?.start ?? []))
    .sort()[0]
  const byClient = new Map<string, BillBasis['billedHours']>()
  if (!from) return byClient
  const rows = await fetchAllRows<Pick<InvoicingEntry, 'company_id' | 'client_name' | 'activity' | 'worked_on' | 'billable_hours'>>(({ from: first, to: last }) =>
    scope.service
      .from('byra_time_entries')
      .select('id, company_id, client_name, activity, worked_on, billable_hours')
      .eq('team_id', scope.teamId)
      .not('invoice_id', 'is', null)
      .gte('worked_on', from)
      .order('id', { ascending: true })
      .range(first, last),
  )
  for (const row of rows) {
    const { activity, worked_on, billable_hours } = row
    byClient.set(clientKey(row), [...(byClient.get(clientKey(row)) ?? []), { activity, worked_on, billable_hours }])
  }
  return byClient
}

/** One client: its agreement, its hours on no invoice yet, and what its bill is worked out from beside them. */
export interface ClientBasis extends Pick<InvoicingClient, 'key' | 'company_id' | 'client_name' | 'agreement' | 'entries' | 'basis'> {
  /** Null for a customer outside Accounted, and for a company that has left the firm. */
  company: ClientFacts | null
}

/** Every client with an agreement or hours on no invoice yet by `through`, and those of `also`. */
export async function loadClientBases(
  scope: InvoicingScope,
  through: string,
  also: ReadonlyArray<Pick<InvoicingEntry, 'company_id' | 'client_name'>> = [],
): Promise<ClientBasis[]> {
  const [agreements, entries, periods] = await Promise.all([
    loadAgreements(scope),
    loadUnbilled(scope, through),
    fetchAllRows<{ agreement_id: string; period_start: string; period_end: string }>(({ from, to }) =>
      scope.service
        .from('byra_billed_periods')
        .select('agreement_id, period_start, period_end')
        .eq('team_id', scope.teamId)
        .order('id', { ascending: true })
        .range(from, to),
    ),
  ])
  const hoursOf = new Map<string, InvoicingEntry[]>()
  for (const entry of entries) hoursOf.set(clientKey(entry), [...(hoursOf.get(clientKey(entry)) ?? []), entry])
  const agreementOf = new Map(agreements.map((agreement) => [clientKey(agreement), agreement]))
  const alsoOf = new Map(also.map((client) => [clientKey(client), client]))
  const companyIds = [...new Set([...entries, ...agreements, ...also].flatMap((row) => (row.company_id ? [row.company_id] : [])))]
  const [facts, billedHours] = await Promise.all([loadClientFacts(scope, companyIds), loadBilledHours(scope, agreements, hoursOf)])

  const billed = new Map<string, BilledInterval[]>()
  for (const row of periods) billed.set(row.agreement_id, [...(billed.get(row.agreement_id) ?? []), { start: row.period_start, end: row.period_end }])

  return [...new Set([...hoursOf.keys(), ...agreementOf.keys(), ...alsoOf.keys()])].map((key): ClientBasis => {
    const own = hoursOf.get(key) ?? []
    const agreement = agreementOf.get(key) ?? null
    const known = (own.at(-1) ?? agreement ?? alsoOf.get(key))!
    const companyId = known.company_id
    const company = (companyId && facts.get(companyId)) || null
    // A client that has left the firm pays for the hours done, not for months to come.
    const basis: BillBasis = {
      terms: agreement && companyId && !company ? { ...agreement, model: 'hourly' } : agreement,
      billedIntervals: agreement ? (billed.get(agreement.id) ?? []) : [],
      billedHours: agreement?.model === 'capped' ? (billedHours.get(key) ?? []) : [],
    }
    return { key, company_id: companyId, client_name: company?.name ?? known.client_name, agreement, entries: own, basis, company }
  })
}

/** Every client with something to invoice by `through`, or hours that wait. */
export async function loadTimeInvoicing(scope: InvoicingScope, through: string): Promise<TimeInvoicing> {
  const [prices, bases, customers] = await Promise.all([loadFirmPrices(scope), loadClientBases(scope, through), loadCustomers(scope)])
  const findCustomer = customerFinder(customers)
  const clients = bases.flatMap(({ company, ...client }): InvoicingClient[] => {
    const bill = rebill(client, prices, { through, groupBy: 'activity' })
    if (bill.lines.length === 0 && bill.entry_ids.length === 0 && !bill.waiting) return []
    return [
      {
        ...client,
        billed_through: client.basis.billedIntervals.map((interval) => interval.end).sort().at(-1) ?? null,
        customer: findCustomer({ chosen: client.agreement?.customer_id ?? null, org_number: company?.org_number ?? null, name: client.client_name }),
        customer_can_be_created: company !== null,
        bill,
      },
    ]
  })
  return { clients: clients.sort((a, b) => a.client_name.localeCompare(b.client_name, 'sv')), prices }
}

/** The intervals of an agreement that are on an invoice, oldest first. */
export async function billedIntervalsOf(scope: InvoicingScope, agreementId: string): Promise<BilledInterval[]> {
  const rows = await fetchAllRows<{ period_start: string; period_end: string }>(({ from, to }) =>
    scope.service
      .from('byra_billed_periods')
      .select('period_start, period_end')
      .eq('team_id', scope.teamId)
      .eq('agreement_id', agreementId)
      .order('period_start', { ascending: true })
      .range(from, to),
  )
  return rows.map((row) => ({ start: row.period_start, end: row.period_end }))
}
