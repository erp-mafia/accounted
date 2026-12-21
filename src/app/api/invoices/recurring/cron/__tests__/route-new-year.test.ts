/**
 * The hourly run on 1 January with only the year before recorded. The run,
 * the issue step and the year's insert are the real ones, over rows that keep
 * what lands; only the posting and the mail are captured.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createMockRequest,
  createTableMockSupabase,
  makeCompanySettings,
  makeCustomer,
  parseJsonResponse,
} from '@/tests/helpers'
import { getActor } from '@/lib/bookkeeping/actor-context'
import type { CreateJournalEntryInput } from '@/types'

type Row = Record<string, unknown>
type Call = { method: string; args: unknown[] }

const db = vi.hoisted(() => ({ tables: {} as Record<string, Record<string, unknown>[]>, client: null as unknown }))
const post = vi.hoisted(() => vi.fn())
const mail = vi.hoisted(() => vi.fn())

const CUSTOMER = makeCustomer({ id: 'cust-1', company_id: 'c-1', email: 'kund@test.se' })

/** The column defaults of the rows the run inserts. */
const DEFAULTS: Record<string, Row> = { invoices: { status: 'draft' }, fiscal_periods: { is_closed: false, locked_at: null } }

/** One table: filters narrow, an insert is stored, an update or delete lands on the rows that match. */
function table(name: string) {
  return (calls: Call[]) => {
    const rows = (db.tables[name] ??= [])
    const arg = (method: string) => calls.find((c) => c.method === method)?.args[0] as Row | Row[] | undefined
    const one = calls.some((c) => c.method === 'single' || c.method === 'maybeSingle')
    const inserted = arg('insert')
    if (inserted) {
      const added = [inserted].flat().map((row) => ({ id: `${name}-${rows.length + 1}`, ...DEFAULTS[name], ...row }))
      rows.push(...added)
      return { data: one ? added[0] : added, error: null }
    }
    const compare: Record<string, (cell: unknown, value: unknown) => boolean> = {
      eq: (cell, value) => (cell ?? null) === value,
      is: (cell, value) => (cell ?? null) === value,
      lte: (cell, value) => String(cell) <= String(value),
      gte: (cell, value) => String(cell) >= String(value),
    }
    let found = rows.filter((row) => calls.every(({ method, args }) => compare[method]?.(row[args[0] as string], args[1]) ?? true))
    const update = arg('update')
    if (update) found.forEach((row) => Object.assign(row, update))
    const order = calls.find((c) => c.method === 'order')
    if (order) {
      const sign = (order.args[1] as { ascending?: boolean } | undefined)?.ascending === false ? -1 : 1
      const key = order.args[0] as string
      found = [...found].sort((a, b) => sign * String(a[key]).localeCompare(String(b[key])))
    }
    // A read never hands out the stored row itself.
    const data = found.map((row) => ({
      ...row,
      ...(name === 'invoices' ? { customer: CUSTOMER, items: db.tables.invoice_items.filter((i) => i.invoice_id === row.id) } : {}),
    }))
    return { data: one ? (data[0] ?? null) : data, error: null }
  }
}

vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => db.client }))
vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))
vi.mock('@/lib/auth/cron', () => ({ verifyCronSecret: () => null }))
vi.mock('@/lib/sandbox/guard', () => ({ isSandboxCompany: async () => false }))
vi.mock('@/lib/usage/free-email', async () => ({ ...(await import('@/tests/free-email-fake')), freeEmailLimitRefusal: async () => null }))
vi.mock('@/lib/bookkeeping/engine', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/engine')>()),
  createJournalEntry: post,
}))
vi.mock('@/lib/invoices/recurring-send-way', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/invoices/recurring-send-way')>()),
  recurringSendWay: async () => 'email',
}))
vi.mock('@/lib/email/service', () => ({ getEmailService: async () => ({ isConfigured: () => true }) }))
vi.mock('@/lib/email/invoice-sender', () => ({ resolveInvoiceSender: async () => undefined }))
vi.mock('@/lib/email/invoice-templates', () => ({
  generateInvoiceEmailHtml: () => '<p>Faktura</p>',
  generateInvoiceEmailText: () => 'Faktura',
  generateInvoiceEmailSubject: () => 'Faktura',
}))
vi.mock('@/lib/extensions/payment-links', () => ({ applyPaymentLinkToInvoice: async () => ({ failure: null }) }))
vi.mock('@/lib/invoices/render-invoice-pdf', () => ({ renderInvoicePdfBuffer: async () => ({ buffer: Buffer.from('pdf') }) }))
vi.mock('@/lib/core/documents/document-service', () => ({ linkToJournalEntry: async () => undefined, uploadDocument: async () => undefined }))
vi.mock('@/lib/invoices/ensure-invoice-number', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/invoices/ensure-invoice-number')>()),
  ensureInvoiceNumber: async (_db: unknown, _company: unknown, invoice: { invoice_number: string | null }) => (invoice.invoice_number = 'F-1'),
}))
vi.mock('@/lib/invoices/invoice-deliveries', () => ({
  // reserve_invoice_delivery admits the person it is recorded for by their role (authorize_invoice_delivery_service_actor).
  reserveInvoiceDelivery: async ({ companyId, userId }: { companyId: string; userId: string }) => {
    const member = db.tables.company_members.find((m) => m.company_id === companyId && m.user_id === userId)
    if (!['owner', 'admin', 'member', 'invoicer'].includes(String(member?.role))) {
      throw new Error('Failed to reserve invoice delivery: invoice delivery actor is not a writable company member')
    }
    return 'delivery-1'
  },
  sendTrackedInvoiceEmail: async (input: unknown) => {
    mail(input)
    return { success: true, deliveryId: 'delivery-1', documentId: 'doc-1' }
  },
}))

import { GET } from '../route'

/** A company with 2026 as its only räkenskapsår and one schedule due on 1 January, set up by user-1. */
function company(options: { role?: string | null; method?: 'accrual' | 'cash'; firstYearStart?: string } = {}) {
  db.tables = {
    recurring_invoice_schedules: [
      {
        id: 's-1', company_id: 'c-1', user_id: 'user-1', customer_id: 'cust-1', name: 'Förvaltning', status: 'active',
        day_of_month: 1, interval_months: 1, send_hour: 8, payment_terms_days: 30, currency: 'SEK', auto_send: true,
        next_run_date: '2027-01-01', last_run_at: '2026-12-01T07:00:00.000Z', last_invoice_id: null, last_run_warning: null,
        generated_count: 4, default_dimensions: {}, end_date: null, period_start: null, notes: null,
        items: [
          { id: 'si-1', schedule_id: 's-1', sort_order: 0, line_type: 'product', description: 'Förvaltning', quantity: 1, unit: 'st', unit_price: 1000, vat_rate: 25 },
        ],
      },
    ],
    fiscal_periods: [
      { id: 'fy-2026', company_id: 'c-1', period_start: options.firstYearStart ?? '2026-01-01', period_end: '2026-12-31', is_closed: false, locked_at: null },
    ],
    company_members: options.role === null ? [] : [{ company_id: 'c-1', user_id: 'user-1', role: options.role ?? 'owner' }],
    companies: [{ id: 'c-1', entity_type: 'aktiebolag' }],
    customers: [{ ...CUSTOMER }],
    company_settings: [
      { ...makeCompanySettings({ company_id: 'c-1', bankgiro: '123-4567', accounting_method: options.method ?? 'accrual' }) },
    ],
    invoices: [],
    invoice_items: [],
  }
}

const schedule = () => db.tables.recurring_invoice_schedules[0]
const opened = () => db.tables.fiscal_periods.slice(1)

async function runAt(instant: string) {
  vi.setSystemTime(new Date(instant))
  const { status } = await parseJsonResponse(await GET(createMockRequest('/api/invoices/recurring/cron')))
  expect(status).toBe(200)
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ['Date'] })
  const names = ['recurring_invoice_schedules', 'fiscal_periods', 'company_members', 'companies', 'customers', 'company_settings', 'invoices', 'invoice_items']
  db.client = createTableMockSupabase(Object.fromEntries(names.map((name) => [name, table(name)]))).supabase
  post.mockImplementation(async (_db: unknown, _company: string, _user: string, input: CreateJournalEntryInput) => ({
    id: `je-${post.mock.calls.length}`,
    ...input,
    actor: getActor(),
  }))
})
afterEach(() => {
  vi.useRealTimers()
})

describe('the recurring invoice run on the first day of a year not recorded yet', () => {
  it.each(['owner', 'admin', 'member', 'invoicer'])('opens the year for the person who set up the schedule (%s) and sends the invoice', async (role) => {
    company({ role })
    await runAt('2027-01-01T07:30:00Z')

    expect(opened()).toMatchObject([
      { user_id: 'user-1', name: 'Räkenskapsår 2027', period_start: '2027-01-01', period_end: '2027-12-31', previous_period_id: 'fy-2026' },
    ])
    expect(post).toHaveBeenCalledTimes(1)
    expect(post.mock.calls[0][3]).toMatchObject({ fiscal_period_id: opened()[0].id, entry_date: '2027-01-01' })
    // The verifikat is still the job's: the person is named for the year alone.
    const { actor } = (await post.mock.results[0].value) as { actor: Row }
    expect(actor).toEqual({ type: 'cron', label: 'cron.recurring_invoices', opensFiscalYearFor: 'user-1' })
    expect(mail).toHaveBeenCalledTimes(1)
    expect(db.tables.invoices).toMatchObject([{ status: 'sent', invoice_date: '2027-01-01' }])
    expect(schedule()).toMatchObject({ next_run_date: '2027-02-01', last_run_warning: null })
  })

  it('sends the invoice under kontantmetoden with no verifikat, and so opens no year', async () => {
    company({ method: 'cash' })
    await runAt('2027-01-01T07:30:00Z')
    expect(mail).toHaveBeenCalledTimes(1)
    expect(post).not.toHaveBeenCalled()
    expect(opened()).toEqual([])
    expect(schedule()).toMatchObject({ next_run_date: '2027-02-01', last_run_warning: null })
  })

  it.each([
    ['has left the company', null],
    ['only reads the books', 'viewer'],
  ])('keeps the invoice as an unnumbered draft to send by hand when the person %s', async (_case, role) => {
    company({ role })
    await runAt('2027-01-01T07:30:00Z')
    expect(opened()).toEqual([])
    expect(post).not.toHaveBeenCalled()
    expect(mail).not.toHaveBeenCalled()
    expect(db.tables.invoices).toMatchObject([{ status: 'draft', invoice_date: '2027-01-01', invoice_number: null }])
    // The delivery is refused before the issue step, so before the year.
    expect(schedule()).toMatchObject({
      next_run_date: '2027-02-01',
      last_run_warning: 'Auto-utskick misslyckades: fakturan finns som utkast och kan skickas manuellt.',
    })
  })

  it('keeps the invoice as a draft and says how to create the year after a first year that can still be extended', async () => {
    company({ firstYearStart: '2026-03-01' })
    await runAt('2027-01-01T07:30:00Z')
    expect(opened()).toEqual([])
    expect(post).not.toHaveBeenCalled()
    expect(mail).not.toHaveBeenCalled()
    expect(db.tables.invoices).toMatchObject([{ status: 'draft', invoice_date: '2027-01-01' }])
    expect(schedule().last_run_warning).toContain('Skapa räkenskapsåret under Inställningar → Bokföring och skatt → Räkenskapsår')
    expect(schedule().last_run_warning).toContain('Fakturan ligger kvar som utkast')

    // The schedule has moved on: the refused invoice waits as a draft for a
    // person, and the next run bills its own month, once, in the year by then there.
    expect(schedule().next_run_date).toBe('2027-02-01')
    db.tables.fiscal_periods.push({ id: 'fy-2027', company_id: 'c-1', period_start: '2027-01-01', period_end: '2027-12-31', is_closed: false, locked_at: null })
    await runAt('2027-02-01T07:30:00Z')
    expect(db.tables.invoices).toMatchObject([
      { status: 'draft', invoice_date: '2027-01-01' },
      { status: 'sent', invoice_date: '2027-02-01' },
    ])
    expect(post).toHaveBeenCalledTimes(1)
  })
})
