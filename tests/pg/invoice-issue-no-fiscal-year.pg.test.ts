/**
 * Markera som skickad (issueAndBookInvoice, the issue core of every send
 * door) on an invoice date no open fiscal year covers, against real Postgres.
 * The company has an open year 2026 after a closed 2025, and no year after
 * 2026 yet. What must hold:
 *   - a draft dated 2027-01-07 is refused as INVOICE_BOOK_NO_FISCAL_PERIOD
 *     (400, the code the Bokför step answers for the same date), with a
 *     sentence that names the date and both ways on. It used to be a 500
 *     INVOICE_MARK_SENT_BOOK_FAILED with the cause only in a log line;
 *   - a draft dated in the closed year is refused as PERIOD_LOCKED, with the
 *     reason and the year, as the Bokför step answers it;
 *   - either way the invoice is a draft again and no verifikat is written;
 *   - a draft dated in the open year is issued and booked as before.
 *
 * What is not real: the HTTP hop to PostgREST (tests/pg/postgrest-over-pg.ts),
 * the PDF render, and the upload of the archived copy, since pg-real has no
 * storage: that step answers its own "pdf_archive" partial failure.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import { issueAndBookInvoice, type IssuableInvoice } from '@/lib/invoices/issue-and-book-invoice'
import { commitPendingOperation } from '@/lib/pending-operations/commit'
import type { CompanySettings, PendingOperation } from '@/types'
import { insertFiscalPeriod, seedCompany } from './fixtures'
import { getPool } from './setup'
import type { PgRest } from './postgrest-over-pg'

const shim = vi.hoisted(() => ({ rest: null as PgRest | null }))

/** supabase-js resolves a WebSocket constructor eagerly; nothing here subscribes. */
class UnusedRealtimeTransport {
  constructor() {
    throw new Error('pg-real: realtime is not used')
  }
}

vi.mock('@/lib/supabase/service-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/supabase/service-client')>()
  const { createPgRest } = await import('./postgrest-over-pg')
  shim.rest ??= createPgRest({ role: 'service_role' })
  return {
    ...actual,
    createServiceRoleClient: (_url: string, _key: string, options?: Parameters<typeof actual.createServiceRoleClient>[2]) =>
      actual.createServiceRoleClient('http://pg-real.invalid', 'pg-real-service-role', {
        ...options,
        global: { ...options?.global, fetch: shim.rest!.fetch },
        realtime: { transport: UnusedRealtimeTransport as never },
      }),
  }
})
vi.mock('@/lib/supabase/server', async (importOriginal) => {
  const serviceClient = await import('@/lib/supabase/service-client')
  return {
    ...(await importOriginal<typeof import('@/lib/supabase/server')>()),
    createServiceClient: () => serviceClient.createServiceRoleClient('', ''),
    createClient: async () => {
      throw new Error('pg-real: no request scope (cookie session) in this test')
    },
  }
})
vi.mock('@/lib/invoices/render-invoice-pdf', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/invoices/render-invoice-pdf')>()),
  renderInvoicePdfBuffer: async () => ({ buffer: Buffer.from('%PDF-1.4 pg-real') }),
}))
vi.mock('@/lib/core/documents/document-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/core/documents/document-service')>()),
  uploadDocument: async () => {
    throw new Error('pg-real: no storage')
  },
}))

afterEach(() => {
  const unsupported = shim.rest?.unsupported.splice(0) ?? []
  expect(unsupported).toEqual([])
})

const log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, child: () => log } as never

interface Seed {
  owner: string
  companyId: string
  customerId: string
  closedYearId: string
}

let seed: Seed

beforeAll(async () => {
  // The open year 2026 (seedCompany) and a closed 2025 before it.
  const { userId: owner, companyId } = await seedCompany()
  const closedYearId = await insertFiscalPeriod({
    userId: owner,
    companyId,
    name: '2025',
    periodStart: '2025-01-01',
    periodEnd: '2025-12-31',
    isClosed: true,
  })
  await getPool().query(
    `INSERT INTO public.company_settings
       (user_id, company_id, entity_type, accounting_method, vat_registered, vat_number, company_name, org_number,
        bankgiro, address_line1, postal_code, city)
     VALUES ($1, $2, 'aktiebolag', 'accrual', true, 'SE556677889901', 'Konsultbolaget AB', '556677-8899',
             '5050-1055', 'Testgatan 1', '111 22', 'Stockholm')`,
    [owner, companyId],
  )
  const { rows } = await getPool().query<{ id: string }>(
    `INSERT INTO public.customers
       (user_id, company_id, name, customer_type, country, org_number, vat_number, address_line1, postal_code, city)
     VALUES ($1, $2, 'Kund AB', 'swedish_business', 'SE', '559900-1234', 'SE559900123401', 'Storgatan 1', '111 22', 'Stockholm')
     RETURNING id::text AS id`,
    [owner, companyId],
  )
  seed = { owner, companyId, customerId: rows[0].id, closedYearId }
})

/** A draft through the staged create_invoice door, approved by the owner: it builds the row as every door does. */
async function draft(invoiceDate: string, dueDate: string): Promise<string> {
  const { rows } = await getPool().query<PendingOperation>(
    `INSERT INTO public.pending_operations (user_id, company_id, operation_type, title, params)
     VALUES ($1, $2, 'create_invoice', 'create_invoice', $3) RETURNING *`,
    [
      seed.owner,
      seed.companyId,
      JSON.stringify({
        customer_id: seed.customerId,
        invoice_date: invoiceDate,
        due_date: dueDate,
        currency: 'SEK',
        items: [{ description: 'Konsulttimmar', quantity: 12, unit: 'tim', unit_price: 100, vat_rate: 25 }],
      }),
    ],
  )
  const result = await commitPendingOperation(createServiceClientNoCookies(), seed.owner, seed.companyId, rows[0], {
    commitMethod: 'user_accept',
    actor: { type: 'user' },
  })
  expect(result.status, JSON.stringify(result)).toBe('committed')
  return (result as { data?: { invoice_id: string } }).data!.invoice_id
}

/** Markera som skickad: the issue core the dashboard, v1 and the approvals run. */
async function markSent(invoiceId: string) {
  const supabase = createServiceClientNoCookies()
  const { data: invoice, error } = await supabase
    .from('invoices')
    .select('*, customer:customers(*), items:invoice_items(*)')
    .eq('id', invoiceId)
    .single()
  expect(error).toBeNull()
  const { data: settings } = await supabase.from('company_settings').select('*').eq('company_id', seed.companyId).single()
  return runWithActor({ type: 'user' }, () =>
    issueAndBookInvoice({
      supabase,
      companyId: seed.companyId,
      userId: seed.owner,
      invoice: invoice as IssuableInvoice,
      settings: settings as CompanySettings,
      log,
    }),
  )
}

async function invoiceRow(invoiceId: string) {
  const { rows } = await getPool().query<{ status: string; journal_entry_id: string | null }>(
    `SELECT status, journal_entry_id::text FROM public.invoices WHERE id = $1`,
    [invoiceId],
  )
  return rows[0]
}

async function verifikatCount(): Promise<number> {
  const { rows } = await getPool().query<{ n: number }>(
    `SELECT count(*)::int AS n FROM public.journal_entries WHERE company_id = $1`,
    [seed.companyId],
  )
  return rows[0].n
}

// 60 s each: the first issue loads the engine and lib/init, a cold module graph.
describe('Markera som skickad on an invoice date no open fiscal year covers', () => {
  it('refuses a draft dated after the last fiscal year with INVOICE_BOOK_NO_FISCAL_PERIOD, naming the date', async () => {
    const invoiceId = await draft('2027-01-07', '2027-02-06')
    const before = await verifikatCount()

    const result = await markSent(invoiceId)

    expect(result).toEqual({
      ok: false,
      errorCode: 'INVOICE_BOOK_NO_FISCAL_PERIOD',
      details: { invoiceDate: '2027-01-07' },
      messageSv:
        'Det finns inget räkenskapsår som täcker fakturadatumet 2027-01-07. Skapa räkenskapsåret under Inställningar → Bokföring och skatt → Räkenskapsår, eller ändra fakturadatumet. Är företagets första räkenskapsår kortare än tolv månader kan du i stället förlänga det där, till högst 18 månader.',
      messageEn:
        'No fiscal year covers the invoice date 2027-01-07. Create the fiscal year under Settings → Bookkeeping and tax → Fiscal years, or change the invoice date. If the company\'s first fiscal year is shorter than twelve months, you can extend it there instead, to at most 18 months.',
    })
    expect(await invoiceRow(invoiceId)).toEqual({ status: 'draft', journal_entry_id: null })
    expect(await verifikatCount()).toBe(before)
  }, 60_000)

  it('refuses a draft dated in the closed year with PERIOD_LOCKED, as the Bokför step does', async () => {
    const invoiceId = await draft('2025-12-20', '2026-01-19')
    const before = await verifikatCount()

    const result = await markSent(invoiceId)

    expect(result).toEqual({
      ok: false,
      errorCode: 'PERIOD_LOCKED',
      details: { reason: 'period_is_closed', fiscal_period_id: seed.closedYearId, invoice_date: '2025-12-20' },
    })
    expect(await invoiceRow(invoiceId)).toEqual({ status: 'draft', journal_entry_id: null })
    expect(await verifikatCount()).toBe(before)
  }, 60_000)

  it('issues and books a draft dated in the open year as before', async () => {
    const invoiceId = await draft('2026-12-01', '2026-12-31')

    const result = await markSent(invoiceId)

    expect(result.ok, JSON.stringify(result)).toBe(true)
    if (!result.ok) return
    expect(result.journalEntryId).toBeTruthy()
    expect(await invoiceRow(invoiceId)).toEqual({ status: 'sent', journal_entry_id: result.journalEntryId })
  }, 60_000)
})
