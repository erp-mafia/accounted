/**
 * The invoicing-only role ("Fakturering") marks a quote and an invoice sent
 * through issueAndBookInvoice, the issue core POST /api/invoices/[id]/mark-sent
 * runs, on the company-scoped service client the route gives the role
 * (lib/auth/company-scoped-client.ts), against real Postgres. What must hold:
 *   - the quote is issued and its manual delivery is recorded with the
 *     invoicer as its sender, with no partial failure. Before
 *     20261203161700_invoicer_records_invoice_deliveries the database refused
 *     the record: the issue answered ok with a "delivery_history" partial
 *     failure and the invoice had no delivery history;
 *   - an invoice under faktureringsmetoden is issued the same way and its
 *     verifikat is posted through the engine, so nothing else on the way
 *     refuses the role.
 *
 * What is not real: the HTTP hop to PostgREST (tests/pg/postgrest-over-pg.ts),
 * the PDF render, and the upload of the archived copy, since pg-real has no
 * storage: that step answers its own "pdf_archive" partial failure, as it
 * would on a storage outage.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { createCompanyScopedClient } from '@/lib/auth/company-scoped-client'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import { issueAndBookInvoice, type IssuableInvoice } from '@/lib/invoices/issue-and-book-invoice'
import { commitPendingOperation } from '@/lib/pending-operations/commit'
import type { CompanySettings, PendingOperation } from '@/types'
import { insertAuthUser, insertCompanyMember, seedCompany } from './fixtures'
import { getPool } from './setup'
import type { PgRest } from './postgrest-over-pg'

const SUPABASE_URL = 'http://pg-real.invalid'

const shim = vi.hoisted(() => ({ rest: null as PgRest | null }))

/** supabase-js resolves a WebSocket constructor eagerly; nothing here subscribes. */
class UnusedRealtimeTransport {
  constructor() {
    throw new Error('pg-real: realtime is not used')
  }
}

// Every service-role client talks to the shim. The company-scoped client
// brings its own fetch, which checks each request and then sends it through
// the global fetch: that one is stubbed to the shim in the test.
vi.mock('@/lib/supabase/service-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/supabase/service-client')>()
  const { createPgRest } = await import('./postgrest-over-pg')
  shim.rest ??= createPgRest({ role: 'service_role' })
  return {
    ...actual,
    createServiceRoleClient: (_url: string, _key: string, options?: Parameters<typeof actual.createServiceRoleClient>[2]) =>
      actual.createServiceRoleClient(SUPABASE_URL, 'pg-real-service-role', {
        ...options,
        global: { ...options?.global, fetch: options?.global?.fetch ?? shim.rest!.fetch },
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
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  const unsupported = shim.rest?.unsupported.splice(0) ?? []
  expect(unsupported).toEqual([])
})

const log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, child: () => log } as never

interface Seed {
  owner: string
  invoicer: string
  companyId: string
  customerId: string
}

let seed: Seed

beforeAll(async () => {
  const { userId: owner, companyId } = await seedCompany()
  const invoicer = await insertAuthUser()
  await insertCompanyMember({ companyId, userId: invoicer, role: 'invoicer' })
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
  seed = { owner, invoicer, companyId, customerId: rows[0].id }
})

/** A draft through the staged create_invoice door, approved by the owner: it builds the row as every door does. */
async function draft(documentType: 'invoice' | 'quote'): Promise<string> {
  const { rows } = await getPool().query<PendingOperation>(
    `INSERT INTO public.pending_operations (user_id, company_id, operation_type, title, params)
     VALUES ($1, $2, 'create_invoice', 'create_invoice', $3) RETURNING *`,
    [
      seed.owner,
      seed.companyId,
      JSON.stringify({
        customer_id: seed.customerId,
        document_type: documentType,
        ...(documentType === 'quote' ? { valid_until: '2026-12-31' } : {}),
        invoice_date: '2026-12-01',
        due_date: '2026-12-31',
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

/** Markera som skickad as the invoicer: the route's issue core on the client the route gives the role. */
async function markSentAsInvoicer(invoiceId: string) {
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', SUPABASE_URL)
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'pg-real-service-role')
  vi.stubGlobal('fetch', shim.rest!.fetch)
  const supabase = createCompanyScopedClient({ companyId: seed.companyId, userId: seed.invoicer })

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
      userId: seed.invoicer,
      invoice: invoice as IssuableInvoice,
      settings: settings as CompanySettings,
      log,
    }),
  )
}

async function deliveriesOf(invoiceId: string) {
  const { rows } = await getPool().query(
    `SELECT user_id::text, channel, status FROM public.invoice_deliveries WHERE invoice_id = $1`,
    [invoiceId],
  )
  return rows
}

// 60 s each: the first invoice.sent loads lib/init, a cold module graph.
describe('the invoicing role marks sent through the issue core', () => {
  it('records the delivery of a quote it marks sent, with no partial failure', async () => {
    const quoteId = await draft('quote')

    const result = await markSentAsInvoicer(quoteId)

    expect(result).toEqual({ ok: true, journalEntryId: null, partialFailures: [] })
    const { rows } = await getPool().query(`SELECT status, invoice_number FROM public.invoices WHERE id = $1`, [quoteId])
    expect(rows[0].status).toBe('sent')
    expect(rows[0].invoice_number).toMatch(/^OF-/)
    expect(await deliveriesOf(quoteId)).toEqual([{ user_id: seed.invoicer, channel: 'manual', status: 'marked_sent' }])
  }, 60_000)

  it('books an invoice through the engine and records its delivery', async () => {
    const invoiceId = await draft('invoice')

    const result = await markSentAsInvoicer(invoiceId)

    // pg-real has no storage, so archiving the PDF is the only step left out.
    expect(result.ok, JSON.stringify(result)).toBe(true)
    if (!result.ok) return
    expect(result.partialFailures.map((failure) => failure.step)).toEqual(['pdf_archive'])
    const { rows } = await getPool().query(
      `SELECT e.status, e.user_id::text,
              (SELECT sum(l.debit_amount)::float8 FROM public.journal_entry_lines l WHERE l.journal_entry_id = e.id) AS debit,
              (SELECT sum(l.credit_amount)::float8 FROM public.journal_entry_lines l WHERE l.journal_entry_id = e.id) AS credit
         FROM public.journal_entries e WHERE e.id = $1`,
      [result.journalEntryId],
    )
    expect(rows).toEqual([{ status: 'posted', user_id: seed.invoicer, debit: 1500, credit: 1500 }])
    expect(await deliveriesOf(invoiceId)).toEqual([{ user_id: seed.invoicer, channel: 'manual', status: 'marked_sent' }])
  }, 60_000)
})
