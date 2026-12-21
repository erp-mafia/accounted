/**
 * Issuing a kreditfaktura dated a day no open fiscal year covers, against
 * real Postgres. Each company has an open year 2026 and no year after it.
 * What must hold:
 *   - the dashboard's issue step (issueCreditNoteDraft, behind Markera som
 *     skickad) refuses a credit-note draft made on 2027-01-07 as
 *     INVOICE_BOOK_NO_FISCAL_PERIOD (400, the code every invoice issue door
 *     answers for that date), with a sentence that names the date and the
 *     year to create. It used to be a 500 INVOICE_CREDIT_ISSUE_INCOMPLETE
 *     that asked to try again, which could not help;
 *   - a credit-note draft whose year was closed before it was issued is
 *     refused as PERIOD_LOCKED, with the reason and the year;
 *   - either way the credit note is a draft again, no verifikat is written
 *     and the original keeps its status; once the year exists, the same
 *     draft is issued and books its reversal;
 *   - the one-call credit (creditInvoice, behind v1 POST /invoices/{id}/credit
 *     and the agent's approval) on such a day answers the same, before any
 *     row is written. It answered INVOICE_CREDIT_PERIOD_LOCKED, as if the
 *     books were locked.
 *
 * What is not real: the HTTP hop to PostgREST (tests/pg/postgrest-over-pg.ts),
 * the clock of the credit doors (todayIsoStockholm, set per case: the day a
 * credit note is made is its date), the PDF render, and the upload of the
 * archived copy, since pg-real has no storage: that step answers its own
 * "pdf_archive" partial failure.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import { createCreditNoteDraft, creditInvoice, issueCreditNoteDraft } from '@/lib/invoices/credit-invoice'
import { issueAndBookInvoice, type IssuableInvoice } from '@/lib/invoices/issue-and-book-invoice'
import { commitPendingOperation } from '@/lib/pending-operations/commit'
import type { CompanySettings, CreditNote, Invoice, InvoiceItem, PendingOperation } from '@/types'
import { insertFiscalPeriod, seedCompany } from './fixtures'
import { getPool } from './setup'
import type { PgRest } from './postgrest-over-pg'

const shim = vi.hoisted(() => ({ rest: null as PgRest | null }))
/** The day the credit doors date a kreditfaktura; null reads the real clock. */
const clock = vi.hoisted(() => ({ today: null as string | null }))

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
vi.mock('@/lib/dates/iso', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/dates/iso')>()
  return { ...actual, todayIsoStockholm: () => clock.today ?? actual.todayIsoStockholm() }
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
  clock.today = null
  const unsupported = shim.rest?.unsupported.splice(0) ?? []
  expect(unsupported).toEqual([])
})

const log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, child: () => log } as never

const NO_YEAR_SV =
  'Det finns inget räkenskapsår som täcker fakturadatumet 2027-01-07. Skapa räkenskapsåret under Inställningar → Bokföring och skatt → Räkenskapsår och försök igen. Är företagets första räkenskapsår kortare än tolv månader kan du i stället förlänga det där, till högst 18 månader.'
const NO_YEAR_EN =
  'No fiscal year covers the invoice date 2027-01-07. Create the fiscal year under Settings → Bookkeeping and tax → Fiscal years and try again. If the company\'s first fiscal year is shorter than twelve months, you can extend it there instead, to at most 18 months.'

interface Seed {
  owner: string
  companyId: string
  customerId: string
}

/** An aktiebolag under faktureringsmetoden with the open year 2026 (seedCompany) and one customer. */
async function company(): Promise<Seed> {
  const { userId: owner, companyId } = await seedCompany()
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
  return { owner, companyId, customerId: rows[0].id }
}

const ctxOf = (seed: Seed) => ({
  supabase: createServiceClientNoCookies(),
  companyId: seed.companyId,
  userId: seed.owner,
  log,
})

async function settingsOf(seed: Seed): Promise<CompanySettings> {
  const { data, error } = await createServiceClientNoCookies()
    .from('company_settings')
    .select('*')
    .eq('company_id', seed.companyId)
    .single()
  expect(error).toBeNull()
  return data as CompanySettings
}

/** An issued, booked invoice: a draft through the staged create_invoice door, then Markera som skickad. */
async function issuedInvoice(seed: Seed, invoiceDate: string, dueDate: string): Promise<string> {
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
  const created = await commitPendingOperation(createServiceClientNoCookies(), seed.owner, seed.companyId, rows[0], {
    commitMethod: 'user_accept',
    actor: { type: 'user' },
  })
  expect(created.status, JSON.stringify(created)).toBe('committed')
  const invoiceId = (created as { data?: { invoice_id: string } }).data!.invoice_id

  const supabase = createServiceClientNoCookies()
  const { data: invoice } = await supabase
    .from('invoices')
    .select('*, customer:customers(*), items:invoice_items(*)')
    .eq('id', invoiceId)
    .single()
  const issued = await runWithActor({ type: 'user' }, async () =>
    issueAndBookInvoice({
      supabase,
      companyId: seed.companyId,
      userId: seed.owner,
      invoice: invoice as IssuableInvoice,
      settings: await settingsOf(seed),
      log,
    }),
  )
  expect(issued.ok, JSON.stringify(issued)).toBe(true)
  return invoiceId
}

/** Kreditera in the dashboard: the credit-note draft, made on `today`, which is its date. */
async function creditNoteDraft(seed: Seed, originalId: string, today: string): Promise<string> {
  const supabase = createServiceClientNoCookies()
  const { data: original } = await supabase
    .from('invoices')
    .select('*, items:invoice_items(*)')
    .eq('id', originalId)
    .single()
  clock.today = today
  const draft = await createCreditNoteDraft(
    supabase,
    seed.companyId,
    seed.owner,
    original as Invoice & { items: InvoiceItem[] },
    { reason: 'Fel pris' },
    log,
  )
  clock.today = null
  expect(draft.ok, JSON.stringify(draft)).toBe(true)
  if (!draft.ok) throw new Error('unreachable')
  expect(draft.creditNote.invoice_date).toBe(today)
  return draft.creditNote.id
}

/** Markera som skickad on the credit-note draft: the issue step the dashboard's mark-sent and send run. */
async function issueDraft(seed: Seed, creditNoteId: string) {
  const supabase = createServiceClientNoCookies()
  const { data: creditNote } = await supabase
    .from('invoices')
    .select('*, customer:customers(*), items:invoice_items(*)')
    .eq('id', creditNoteId)
    .single()
  const settings = await settingsOf(seed)
  return runWithActor({ type: 'user' }, () =>
    issueCreditNoteDraft({
      supabase,
      companyId: seed.companyId,
      userId: seed.owner,
      creditNote: creditNote as CreditNote,
      settings,
      log,
      recordDelivery: true,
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

async function verifikatCount(seed: Seed): Promise<number> {
  const { rows } = await getPool().query<{ n: number }>(
    `SELECT count(*)::int AS n FROM public.journal_entries WHERE company_id = $1`,
    [seed.companyId],
  )
  return rows[0].n
}

async function creditNotesOf(originalId: string): Promise<number> {
  const { rows } = await getPool().query<{ n: number }>(
    `SELECT count(*)::int AS n FROM public.invoices WHERE credited_invoice_id = $1`,
    [originalId],
  )
  return rows[0].n
}

// 60 s each: the first issue loads the engine and lib/init, a cold module graph.
describe('a kreditfaktura dated a day no open fiscal year covers', () => {
  it('the dashboard issue refuses it with INVOICE_BOOK_NO_FISCAL_PERIOD, naming the date; once the year exists it is issued', async () => {
    const seed = await company()
    const originalId = await issuedInvoice(seed, '2026-11-20', '2026-12-20')
    const creditNoteId = await creditNoteDraft(seed, originalId, '2027-01-07')
    const before = await verifikatCount(seed)

    const refused = await issueDraft(seed, creditNoteId)

    expect(refused).toEqual({
      ok: false,
      code: 'INVOICE_BOOK_NO_FISCAL_PERIOD',
      details: { invoiceDate: '2027-01-07' },
      messageSv: NO_YEAR_SV,
      messageEn: NO_YEAR_EN,
      failures: [
        {
          step: 'journal_entry',
          code: 'INVOICE_BOOK_NO_FISCAL_PERIOD',
          details: { invoiceDate: '2027-01-07' },
          reason: NO_YEAR_SV,
          messageSv: NO_YEAR_SV,
          messageEn: NO_YEAR_EN,
        },
      ],
      journalEntryId: null,
    })
    expect(await invoiceRow(creditNoteId)).toEqual({ status: 'draft', journal_entry_id: null })
    expect((await invoiceRow(originalId)).status).toBe('sent')
    expect(await verifikatCount(seed)).toBe(before)

    // What the sentence says to do: create the year, then try again.
    await insertFiscalPeriod({
      userId: seed.owner,
      companyId: seed.companyId,
      name: '2027',
      periodStart: '2027-01-01',
      periodEnd: '2027-12-31',
    })
    const issued = await issueDraft(seed, creditNoteId)

    expect(issued.ok, JSON.stringify(issued)).toBe(true)
    if (!issued.ok) return
    expect(issued.journalEntryId).toBeTruthy()
    expect(await invoiceRow(creditNoteId)).toEqual({ status: 'sent', journal_entry_id: issued.journalEntryId })
    expect((await invoiceRow(originalId)).status).toBe('credited')
  }, 60_000)

  it('the dashboard issue refuses a draft whose year was closed meanwhile with PERIOD_LOCKED', async () => {
    const seed = await company()
    const closedYearId = await insertFiscalPeriod({
      userId: seed.owner,
      companyId: seed.companyId,
      name: '2025',
      periodStart: '2025-01-01',
      periodEnd: '2025-12-31',
    })
    const originalId = await issuedInvoice(seed, '2025-12-01', '2025-12-31')
    const creditNoteId = await creditNoteDraft(seed, originalId, '2025-12-30')
    // The bokslut of 2025 closes the year before the draft is issued.
    await getPool().query(`UPDATE public.fiscal_periods SET is_closed = true, closed_at = now() WHERE id = $1`, [closedYearId])
    const before = await verifikatCount(seed)

    const refused = await issueDraft(seed, creditNoteId)

    expect(refused).toMatchObject({
      ok: false,
      code: 'PERIOD_LOCKED',
      details: { reason: 'period_is_closed', fiscal_period_id: closedYearId, invoice_date: '2025-12-30' },
    })
    expect(refused).not.toHaveProperty('messageSv')
    expect(await invoiceRow(creditNoteId)).toEqual({ status: 'draft', journal_entry_id: null })
    expect((await invoiceRow(originalId)).status).toBe('sent')
    expect(await verifikatCount(seed)).toBe(before)
  }, 60_000)

  it('the one-call credit (v1 and the agent\'s approval) answers the same before any row is written', async () => {
    const seed = await company()
    const originalId = await issuedInvoice(seed, '2026-11-25', '2026-12-25')
    const before = await verifikatCount(seed)

    clock.today = '2027-01-07'
    const refused = await runWithActor({ type: 'user' }, () => creditInvoice(ctxOf(seed), originalId, { reason: 'Fel pris' }))

    expect(refused).toEqual({
      ok: false,
      code: 'INVOICE_BOOK_NO_FISCAL_PERIOD',
      details: { invoiceDate: '2027-01-07' },
      messageSv: NO_YEAR_SV,
      messageEn: NO_YEAR_EN,
    })
    expect(await creditNotesOf(originalId)).toBe(0)
    expect((await invoiceRow(originalId)).status).toBe('sent')
    expect(await verifikatCount(seed)).toBe(before)
  }, 60_000)
})
