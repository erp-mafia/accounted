/**
 * Fetchers behind the reference-data hooks. Pure async functions so they can
 * be unit-tested without React and reused by `preload()` warm-ups.
 *
 * Two transports, chosen per data set:
 *   - Browser Supabase for the trivial RLS-scoped selects (fiscal periods,
 *     cash accounts). These mirror the corresponding API routes exactly
 *     (period.list ordering, listForCompany ordering) and save the proxy +
 *     route-wrapper round trips the API path pays.
 *   - `/api/...` for lists whose route does real work the client must not
 *     reimplement: accounts (list_company_accounts RPC with the paged
 *     fallback), dimensions (ensure_company_dimensions + pagination),
 *     booking templates (team scoping + last-used ordering), customers
 *     (personal-number masking), suppliers and articles.
 *
 * Do not import lib/cash-accounts/service.ts here: it pulls lib/logger and
 * the account-sync module into the client bundle. The two order() clauses
 * are mirrored instead and pinned by a test.
 */

import { createClient } from '@/lib/supabase/client'
import type {
  EmployeeMasked,
  Article,
  BASAccount,
  BookingTemplateLibrary,
  Customer,
  FiscalPeriod,
  Supplier,
  InvoiceDesign,
} from '@/types'
import type { DimensionDto } from '@/components/dimensions/types'
import type { CashAccountWithBank } from '@/lib/cash-accounts/labels'
import type { VatRegistrationDto } from '@/lib/vat/vat-registrations'

export class ReferenceFetchError extends Error {
  readonly status: number
  readonly body: unknown

  constructor(url: string, status: number, body: unknown) {
    super(`Reference data request failed: ${status} ${url}`)
    this.name = 'ReferenceFetchError'
    this.status = status
    this.body = body
  }
}

/**
 * A booking_templates row as the list route returns it, with its last-used
 * stamp and the per-company hidden flag. `is_hidden` templates stay in the
 * payload so the settings panel can offer restore; pickers filter them out.
 */
export type BookingTemplateWithUsage = BookingTemplateLibrary & {
  last_used_at: string | null
  is_hidden: boolean
}

export async function fetchFiscalPeriods(companyId: string): Promise<FiscalPeriod[]> {
  const supabase = createClient()
  const { data, error } = await supabase
    .from('fiscal_periods')
    .select('*')
    .eq('company_id', companyId)
    .order('period_start', { ascending: false })
  if (error) throw error
  return (data ?? []) as FiscalPeriod[]
}

// Each row carries its connection's bank name (the Konto cell and brand
// marks read it through lib/cash-accounts/labels.ts); the dashboard layout
// seeds the cache with the same select, mirrored like the order() clauses.
export async function fetchCashAccounts(companyId: string): Promise<CashAccountWithBank[]> {
  const supabase = createClient()
  const { data, error } = await supabase
    .from('cash_accounts')
    .select('*, bank_connection:bank_connections(bank_name, status)')
    .eq('company_id', companyId)
    .order('is_primary', { ascending: false })
    .order('ledger_account', { ascending: true })
  if (error) throw error
  return (data ?? []) as unknown as CashAccountWithBank[]
}

async function getJson<T>(url: string, pick: (body: Record<string, unknown>) => unknown): Promise<T> {
  const res = await fetch(url)
  let body: unknown = null
  try {
    body = await res.json()
  } catch {
    body = null
  }
  if (!res.ok) throw new ReferenceFetchError(url, res.status, body)
  const picked = pick((body ?? {}) as Record<string, unknown>)
  return (picked ?? []) as T
}

export function fetchAccounts(activeOnly = true): Promise<BASAccount[]> {
  const url = activeOnly
    ? '/api/bookkeeping/accounts'
    : '/api/bookkeeping/accounts?active=false'
  return getJson<BASAccount[]>(url, (b) => b.data)
}

/**
 * The active subset of a full chart (fetchAccounts(false)), in the same
 * account-number order the route returns. useAccounts keeps one cache entry
 * for the full chart and derives the active list from it.
 */
export function selectAccounts(accounts: BASAccount[], activeOnly: boolean): BASAccount[] {
  return activeOnly ? accounts.filter((account) => account.is_active) : accounts
}

export function fetchDimensions(): Promise<DimensionDto[]> {
  return getJson<DimensionDto[]>('/api/dimensions', (b) => b.dimensions)
}

export function fetchBookingTemplates(): Promise<BookingTemplateWithUsage[]> {
  return getJson<BookingTemplateWithUsage[]>('/api/settings/booking-templates', (b) => b.data)
}

export function fetchCustomers(): Promise<Customer[]> {
  return getJson<Customer[]>('/api/customers', (b) => b.data)
}

/** One customer by id, archived ones included (GET /api/customers/[id]); null when the body has none. */
export async function fetchCustomer(customerId: string): Promise<Customer | null> {
  const row = await getJson<unknown>(`/api/customers/${encodeURIComponent(customerId)}`, (b) => b.data)
  return row && typeof row === 'object' && !Array.isArray(row) ? (row as Customer) : null
}

export function fetchSuppliers(): Promise<Supplier[]> {
  return getJson<Supplier[]>('/api/suppliers', (b) => b.data)
}

/** The salary roster (GET /api/salary/employees: personnummer masked); active employees unless includeInactive. */
export function fetchEmployees(includeInactive = false): Promise<EmployeeMasked[]> {
  const url = includeInactive ? '/api/salary/employees?active=false' : '/api/salary/employees'
  return getJson<EmployeeMasked[]>(url, (b) => b.data)
}

export function fetchArticles(includeInactive = false): Promise<Article[]> {
  const url = includeInactive ? '/api/articles?include_inactive=1' : '/api/articles'
  return getJson<Article[]>(url, (b) => b.data)
}

/** The company's VAT registrations in other countries with their accounts, archived ones included. */
export function fetchVatRegistrations(): Promise<VatRegistrationDto[]> {
  return getJson<VatRegistrationDto[]>(
    '/api/vat/registrations?include_archived=true',
    (b) => (b.data as { registrations?: VatRegistrationDto[] } | undefined)?.registrations,
  )
}

/** The company's further invoice looks (lib/invoices/invoice-designs.ts), archived ones included. */
export function fetchInvoiceDesigns(): Promise<InvoiceDesign[]> {
  return getJson<InvoiceDesign[]>(
    '/api/invoice-designs?include_archived=true',
    (b) => (b.data as { designs?: InvoiceDesign[] } | undefined)?.designs,
  )
}
