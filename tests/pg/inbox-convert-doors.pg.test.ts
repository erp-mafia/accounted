/**
 * One inbox item through every door that turns it into a supplier invoice, on
 * real Postgres: the dashboard route, the v1 route on a real API key, the
 * approval of a staged conversion
 * (gnubok_create_supplier_invoice_from_inbox) and the approval of the v1
 * route's own staging (?stage=true). They all run
 * convertInboxItemToSupplierInvoice, so the item decides the answer and the
 * door does not: the same notes, the same events, the same refusals. The
 * approval used to be a 640-line copy of its own, which dropped the channel
 * context, emitted one event and knew no pair guard.
 *
 * What is not real: the HTTP hop to PostgREST (tests/pg/postgrest-over-pg.ts)
 * and the extension door's request context.
 */
import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { invoiceInboxExtension } from '@/extensions/general/invoice-inbox'
import { tools } from '@/extensions/general/mcp-server/server'
import { createServiceClientNoCookies, generateApiKey } from '@/lib/auth/api-keys'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import { eventBus } from '@/lib/events/bus'
import type { ExtensionContext } from '@/lib/extensions/types'
import { commitPendingOperation } from '@/lib/pending-operations/commit'
import { createVatRegistration } from '@/lib/vat/vat-registrations'
import type { PendingOperation } from '@/types'
import { POST as v1Convert } from '@/app/api/v1/companies/[companyId]/inbox-items/[id]/convert/route'
import { testRoutes } from '../helpers'
import { insertPostedJournalEntry, seedCompany } from './fixtures'
import { getPool } from './setup'
import type { PgRest } from './postgrest-over-pg'

const shim = vi.hoisted(() => ({ rest: null as PgRest | null }))
const session = vi.hoisted(() => ({ userId: '', companyId: '' }))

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
vi.mock('@/lib/auth/require-auth', async () => {
  const { createServiceClientNoCookies: client } = await import('@/lib/auth/api-keys')
  return { requireAuth: async () => ({ user: { id: session.userId }, supabase: client(), error: null }) }
})
vi.mock('@/lib/company/context', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/company/context')>()),
  getActiveCompanyId: async () => session.companyId,
  requireCompanyId: async () => session.companyId,
}))
vi.mock('@/lib/auth/require-write', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/require-write')>()),
  requireWritePermission: async () => ({ ok: true }),
}))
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

const log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, child: () => log } as never
const DOORS = ['session', 'v1', 'staged', 'v1-staged'] as const
type Door = (typeof DOORS)[number]

interface Seed {
  userId: string
  companyId: string
  fiscalPeriodId: string
  supplier: string
  apiKey: string
  supabase: ReturnType<typeof createServiceClientNoCookies>
}

async function seed(accountingMethod: 'accrual' | 'cash' = 'accrual'): Promise<Seed> {
  const { userId, companyId, fiscalPeriodId } = await seedCompany()
  await getPool().query(
    `INSERT INTO public.company_settings (user_id, company_id, entity_type, accounting_method, vat_registered, company_name, org_number)
     VALUES ($1, $2, 'aktiebolag', $3, true, 'Konsultbolaget AB', '556677-8899')`,
    [userId, companyId, accountingMethod],
  )
  const { rows } = await getPool().query<{ id: string }>(
    `INSERT INTO public.suppliers (user_id, company_id, name, org_number, supplier_type, default_currency, default_expense_account)
     VALUES ($1, $2, 'Lunchkrogen AB', '559900-1234', 'swedish_business', 'SEK', '6071') RETURNING id::text AS id`,
    [userId, companyId],
  )
  for (const [number, name, cls, type, normal] of [
    ['1930', 'Bank', 1, 'asset', 'debit'],
    ['2440', 'Leverantörsskulder', 2, 'liability', 'credit'],
    ['2641', 'Ingående moms', 2, 'asset', 'debit'],
    ['6071', 'Representation', 6, 'expense', 'debit'],
  ] as const) {
    await getPool().query(
      `INSERT INTO public.chart_of_accounts (user_id, company_id, account_number, account_name, account_class, account_type, normal_balance)
       VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING`,
      [userId, companyId, number, name, cls, type, normal],
    )
  }
  const key = generateApiKey('live')
  await getPool().query(
    `INSERT INTO public.api_keys (user_id, company_id, key_hash, key_prefix, name, scopes) VALUES ($1, $2, $3, $4, 'Bokföringsnyckel', $5)`,
    [userId, companyId, key.hash, key.prefix, ['suppliers:read', 'suppliers:write', 'documents:read', 'documents:write']],
  )
  session.userId = userId
  session.companyId = companyId
  return { userId, companyId, fiscalPeriodId, supplier: rows[0]!.id, apiKey: key.key, supabase: createServiceClientNoCookies() }
}

const NUMBER = 'F-1001'
const READING = {
  documentKind: 'supplier_invoice',
  supplier: { name: 'Lunchkrogen AB', orgNumber: '559900-1234' },
  invoice: { invoiceNumber: NUMBER, invoiceDate: '2026-03-02', dueDate: '2026-04-01', currency: 'SEK' },
  totals: { subtotal: 1000, vatAmount: 250, total: 1250 },
  lineItems: [{ description: 'Kundlunch', quantity: 1, unitPrice: 1000, lineTotal: 1000, vatRate: 25, accountSuggestion: '6071' }],
}
const CHANNEL_CONTEXT = {
  channel: 'whatsapp',
  representation: { purpose: 'Kundmöte', participants: [{ name: 'Anna Berg', company: 'Bolag AB' }] },
  user_note: 'Lunch efter mötet',
}
const NOTES = 'Representation: Anna Berg (Bolag AB) · Syfte: Kundmöte · Lunch efter mötet'

async function document(s: Seed, journalEntryId: string | null = null): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.document_attachments (id, company_id, user_id, storage_path, file_name, sha256_hash, mime_type, journal_entry_id)
     VALUES ($1, $2, $3, $4, 'faktura.pdf', $5, 'application/pdf', $6)`,
    [id, s.companyId, s.userId, `${s.companyId}/${id}.pdf`, `sha-${id}`, journalEntryId],
  )
  return id
}

async function inboxItem(s: Seed, documentId: string, extra: { channelContext?: unknown; resendEmailId?: string; stampedOn?: string; reading?: unknown } = {}): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.invoice_inbox_items (id, company_id, user_id, document_id, status, source, extracted_data, matched_supplier_id, channel_context, resend_email_id, created_journal_entry_id)
     VALUES ($1, $2, $3, $4, 'received', 'email', $5, $6, $7, $8, $9)`,
    [id, s.companyId, s.userId, documentId, JSON.stringify(extra.reading ?? READING), s.supplier, JSON.stringify(extra.channelContext ?? null), extra.resendEmailId ?? null, extra.stampedOn ?? null],
  )
  return id
}

const postedEntry = (s: Seed) =>
  insertPostedJournalEntry({
    userId: s.userId,
    companyId: s.companyId,
    fiscalPeriodId: s.fiscalPeriodId,
    entryDate: '2026-03-02',
    description: 'Bokad för hand',
    lines: [
      { accountNumber: '6071', debitAmount: 1250, creditAmount: 0 },
      { accountNumber: '1930', debitAmount: 0, creditAmount: 1250 },
    ],
  })

function extensionCtx(s: Seed): ExtensionContext {
  return {
    userId: s.userId,
    companyId: s.companyId,
    extensionId: 'invoice-inbox',
    supabase: s.supabase,
    emit: (event: never) => eventBus.emit(event),
    settings: { get: async () => null, set: async () => {} },
    log,
    services: {},
  } as unknown as ExtensionContext
}

const BODY = (s: Seed) => ({
  supplier_id: s.supplier,
  supplier_invoice_number: NUMBER,
  invoice_date: '2026-03-02',
  due_date: '2026-04-01',
  items: [{ description: 'Kundlunch', amount: 1000, account_number: '6071', vat_rate: 0.25 }],
})

let idempotency = 0

async function approve(s: Seed, operationId: string): Promise<{ ok: boolean; code: string | null; body: unknown }> {
  const { rows } = await getPool().query(`SELECT * FROM public.pending_operations WHERE id = $1`, [operationId])
  const result = await runWithActor({ type: 'user' }, () =>
    commitPendingOperation(s.supabase, s.userId, s.companyId, rows[0] as PendingOperation, { commitMethod: 'user_accept', actor: { type: 'user' } }),
  )
  return { ok: result.status === 'committed', code: result.code ?? null, body: result }
}

/** One conversion through one door: did it register, and the refusal's code when not. */
async function convert(
  s: Seed,
  door: Door,
  item: string,
  requestBody: Record<string, unknown> = BODY(s),
  toolArgs: Record<string, unknown> = {},
): Promise<{ ok: boolean; code: string | null; body: unknown }> {
  if (door === 'staged') {
    const tool = tools.find((candidate) => candidate.name === 'gnubok_create_supplier_invoice_from_inbox')!
    let staged: { operation_id?: string }
    try {
      staged = (await tool.execute({ inbox_item_id: item, ...toolArgs, __keyScopes: [] } as never, s.companyId, s.userId, s.supabase as never, { type: 'api_key' } as never)) as { operation_id?: string }
    } catch (err) {
      return { ok: false, code: (err as { code?: string }).code ?? null, body: String(err) }
    }
    return approve(s, staged.operation_id!)
  }
  const body = JSON.stringify(requestBody)
  if (door === 'v1-staged') {
    // Staged by the API key with the same body, then approved by a person.
    const staging = await v1Convert(
      new Request(`http://localhost/api/v1/companies/${s.companyId}/inbox-items/${item}/convert?stage=true`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${s.apiKey}`, 'Content-Type': 'application/json', 'Idempotency-Key': `pg-stage-${Date.now()}-${++idempotency}` },
        body,
      }),
      { params: Promise.resolve({ companyId: s.companyId, id: item }) },
    )
    const parsed = (await staging.json()) as { data?: { pending_operation_id?: string; status?: string }; error?: { code?: string } }
    if (staging.status !== 202) return { ok: false, code: parsed.error?.code ?? null, body: parsed }
    expect(parsed.data?.status).toBe('pending')
    // Staging registers nothing.
    expect(await invoicesOf(s)).toEqual([])
    return approve(s, parsed.data!.pending_operation_id!)
  }
  const response = await runWithActor({ type: 'user' }, () =>
    door === 'session'
      ? testRoutes(invoiceInboxExtension)
          .find((r) => r.method === 'POST' && r.path === '/items/:id/convert')!
          .handler(new Request(`http://localhost/items/${item}/convert?_id=${item}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body }), extensionCtx(s))
      : v1Convert(
          new Request(`http://localhost/api/v1/companies/${s.companyId}/inbox-items/${item}/convert`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${s.apiKey}`, 'Content-Type': 'application/json', 'Idempotency-Key': `pg-convert-${Date.now()}-${++idempotency}` },
            body,
          }),
          { params: Promise.resolve({ companyId: s.companyId, id: item }) },
        ),
  )
  const parsed = (await response.json()) as { error?: { code?: string } | string }
  return { ok: response.ok, code: typeof parsed.error === 'object' ? (parsed.error.code ?? null) : null, body: parsed }
}

async function invoicesOf(s: Seed) {
  const { rows } = await getPool().query<{ id: string; notes: string | null; total: string; subtotal: string; vat_amount: string; document_id: string | null; registration_journal_entry_id: string | null }>(
    `SELECT id::text, notes, total::text, subtotal::text, vat_amount::text, document_id::text, registration_journal_entry_id::text FROM public.supplier_invoices WHERE company_id = $1`,
    [s.companyId],
  )
  return rows
}

const emitted: string[] = []

beforeEach(() => {
  vi.stubEnv('POSTING_EVENTS', '')
  emitted.length = 0
  eventBus.clear()
  for (const type of ['supplier_invoice.registered', 'supplier_invoice.confirmed'] as const) {
    eventBus.on(type, async () => {
      emitted.push(type)
    })
  }
})

afterEach(() => {
  vi.unstubAllEnvs()
  eventBus.clear()
  expect(shim.rest?.unsupported.splice(0) ?? []).toEqual([])
})

describe('every door registers the same invoice', () => {
  it.each(DOORS)('%s: the chat context lands in the notes, both events fire, the document holds the verifikat', { timeout: 60_000 }, async (door) => {
    const s = await seed()
    const documentId = await document(s)
    const item = await inboxItem(s, documentId, { channelContext: CHANNEL_CONTEXT })

    const answer = await convert(s, door, item)

    expect(answer.ok, JSON.stringify(answer.body)).toBe(true)
    const [invoice] = await invoicesOf(s)
    expect(invoice).toMatchObject({ notes: NOTES, total: '1250', subtotal: '1000', vat_amount: '250', document_id: documentId })
    expect(emitted).toEqual(['supplier_invoice.registered', 'supplier_invoice.confirmed'])

    const { rows: link } = await getPool().query<{ journal_entry_id: string }>(`SELECT journal_entry_id FROM public.document_attachments WHERE id = $1`, [documentId])
    expect(link[0]!.journal_entry_id).toBe(invoice!.registration_journal_entry_id)
    const { rows: stamped } = await getPool().query<{ created_supplier_invoice_id: string }>(`SELECT created_supplier_invoice_id::text FROM public.invoice_inbox_items WHERE id = $1`, [item])
    expect(stamped[0]!.created_supplier_invoice_id).toBe(invoice!.id)
  })
})

describe('an item bought under the VAT registration in another country', () => {
  const RATE = 11.4523
  // By hand: 1 000.00 EUR = 11 452.30 and 210.00 EUR = 2 404.98 (2 404.983).
  const KINDS = [
    { kind: 'local_vat', charged: 210, lines: { '4010': 11452.3, input: 2404.98, '2440': -13857.28 } },
    { kind: 'eu_acquisition', charged: 0, lines: { '4010': 11452.3, input: 2404.98, owed: -2404.98, '2440': -11452.3 } },
  ] as const

  it.each(DOORS.flatMap((door) => KINDS.map((each) => ({ door, ...each }))))(
    "$door: $kind books the VAT on the registration's accounts",
    { timeout: 60_000 },
    async ({ door, kind, charged, lines }) => {
      const seeded = await seed()
      const { rows: suppliers } = await getPool().query<{ id: string }>(
        `INSERT INTO public.suppliers (user_id, company_id, name, supplier_type, country, default_currency)
         VALUES ($1, $2, 'Exempel Groothandel BV', 'eu_business', 'NL', 'EUR') RETURNING id::text AS id`,
        [seeded.userId, seeded.companyId],
      )
      await getPool().query(
        `INSERT INTO public.chart_of_accounts (user_id, company_id, account_number, account_name, account_class, account_type, normal_balance)
         VALUES ($1, $2, '4010', 'Inköp av varor', 4, 'expense', 'debit') ON CONFLICT DO NOTHING`,
        [seeded.userId, seeded.companyId],
      )
      const s: Seed = { ...seeded, supplier: suppliers[0]!.id }
      const created = await createVatRegistration(
        { supabase: s.supabase, companyId: s.companyId, userId: s.userId, log },
        { country: 'NL', vat_number: 'NL123456789B01', rates: [21, 9] },
      )
      if (!created.ok || 'dryRun' in created) throw new Error(JSON.stringify(created))
      const { registration } = created.data
      const account = (purpose: string) => registration.accounts.find((each) => each.purpose === purpose)!.account_number
      const under = { vat_registration_id: registration.vat_registration_id, registration_purchase: kind }
      const item = await inboxItem(s, await document(s), {
        reading: {
          documentKind: 'supplier_invoice',
          supplier: { name: 'Exempel Groothandel BV' },
          invoice: { invoiceNumber: NUMBER, invoiceDate: '2026-03-02', dueDate: '2026-04-01', currency: 'EUR' },
          totals: { subtotal: 1000, vatAmount: charged, total: 1000 + charged },
          lineItems: [{ description: 'Varor till lagret', quantity: 1, unitPrice: 1000, lineTotal: 1000, vatRate: charged ? 21 : 0, accountSuggestion: '4010' }],
        },
      })

      const answer = await convert(
        s, door, item,
        {
          ...BODY(s), ...under, currency: 'EUR', exchange_rate: RATE,
          items: [{ description: 'Varor till lagret', amount: 1000, account_number: '4010' }],
        },
        { ...under, exchange_rate_override: RATE },
      )

      expect(answer.ok, JSON.stringify(answer.body)).toBe(true)
      const [invoice] = await invoicesOf(s)
      const { rows: stored } = await getPool().query(
        `SELECT vat_registration_id::text, registration_purchase, vat_treatment, reverse_charge, total::float8 AS total FROM public.supplier_invoices WHERE id = $1`,
        [invoice!.id],
      )
      expect(stored).toEqual([{ ...under, vat_treatment: 'foreign_registration', reverse_charge: false, total: 1000 + charged }])
      const { rows: booked } = await getPool().query<{ account_number: string; net: number }>(
        `SELECT account_number, sum(debit_amount - credit_amount)::float8 AS net FROM public.journal_entry_lines WHERE journal_entry_id = $1 GROUP BY 1`,
        [invoice!.registration_journal_entry_id],
      )
      const named: Record<string, string> = { input: account('input_vat'), owed: account('output_vat_self') }
      expect(Object.fromEntries(booked.map((row) => [row.account_number, row.net]))).toEqual(
        Object.fromEntries(Object.entries(lines).map(([key, net]) => [named[key] ?? key, net])),
      )
      // A person approves it: the grant check knows no registration, which it says before the foreign currency.
      if (door === 'staged' || door === 'v1-staged') {
        const { rows } = await getPool().query<{ unfit: string | null }>(
          `SELECT public.supplier_invoice_operation_unfit(params, preview_data) AS unfit FROM public.pending_operations WHERE company_id = $1`,
          [s.companyId],
        )
        expect(rows).toEqual([{ unfit: 'unsupported_params' }])
      }
    },
  )
})

describe('the v1 staging registers what the v1 call registers', () => {
  // Two 25 % lines whose stated VAT is an öre under the VAT on their summed
  // base, a 12 % line on a periodisering, a delivery date, a payment
  // reference and notes cleared: every field the staged lines must carry.
  const RICH = (s: Seed) => ({
    supplier_id: s.supplier,
    supplier_invoice_number: 'F-2002',
    invoice_date: '2026-03-02',
    due_date: '2026-04-01',
    delivery_date: '2026-02-27',
    payment_reference: '4455667788',
    notes: '',
    vat_breakdown: [
      { vat_rate: 0.25, vat_amount: 166.66 },
      { vat_rate: 0.12, vat_amount: 60 },
    ],
    items: [
      { description: 'Kundlunch', amount: 333.33, account_number: '6071', vat_rate: 0.25 },
      { description: 'Kundlunch, dag två', amount: 333.33, account_number: '6071', vat_rate: 0.25 },
      {
        description: 'Kontorsmaterial',
        quantity: 2,
        unit_price: 250,
        account_number: '6110',
        vat_rate: 0.12,
        accrual_period_start: '2026-03-01',
        accrual_period_end: '2026-05-31',
        accrual_balance_account: '1790',
      },
    ],
  })

  async function registered(door: 'v1' | 'v1-staged') {
    const s = await seed()
    for (const [number, name, cls, type, normal] of [
      ['1790', 'Övriga förutbetalda kostnader', 1, 'asset', 'debit'],
      ['6110', 'Kontorsmateriel', 6, 'expense', 'debit'],
    ] as const) {
      await getPool().query(
        `INSERT INTO public.chart_of_accounts (user_id, company_id, account_number, account_name, account_class, account_type, normal_balance)
         VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING`,
        [s.userId, s.companyId, number, name, cls, type, normal],
      )
    }
    const item = await inboxItem(s, await document(s), { channelContext: CHANNEL_CONTEXT })
    const answer = await convert(s, door, item, RICH(s))
    expect(answer.ok, JSON.stringify(answer.body)).toBe(true)
    const { rows: invoices } = await getPool().query(
      `SELECT supplier_invoice_number, invoice_date::text, due_date::text, delivery_date::text, status, currency, exchange_rate::text,
              exchange_rate_date::text, subtotal::text, vat_amount::text, total::text, total_sek::text, remaining_amount::text, vat_treatment, reverse_charge,
              reverse_charge_kind, payment_reference, notes, default_dimensions, registration_journal_entry_id::text
         FROM public.supplier_invoices WHERE company_id = $1`,
      [s.companyId],
    )
    expect(invoices).toHaveLength(1)
    const { registration_journal_entry_id: entryId, ...invoice } = invoices[0] as Record<string, unknown>
    const { rows: items } = await getPool().query(
      `SELECT i.sort_order, i.description, i.quantity::text, i.unit, i.unit_price::text, i.line_total::text, i.account_number, i.vat_rate::text,
              i.vat_amount::text, i.reverse_charge_rate::text, i.accrual_period_start::text, i.accrual_period_end::text,
              i.accrual_balance_account, i.dimensions, i.apply_slp, i.reverse_charge_deduction_share::text
         FROM public.supplier_invoice_items i JOIN public.supplier_invoices si ON si.id = i.supplier_invoice_id
        WHERE si.company_id = $1 ORDER BY i.sort_order`,
      [s.companyId],
    )
    const { rows: lines } = await getPool().query(
      `SELECT account_number, debit_amount::text, credit_amount::text FROM public.journal_entry_lines
        WHERE journal_entry_id = $1 ORDER BY account_number, debit_amount, credit_amount`,
      [entryId],
    )
    return { invoice, items, lines }
  }

  it('the same invoice, rows and registration verifikat', { timeout: 60_000 }, async () => {
    const direct = await registered('v1')
    const staged = await registered('v1-staged')

    expect(direct.invoice).toMatchObject({ delivery_date: '2026-02-27', payment_reference: '4455667788', notes: null, vat_amount: '226.66' })
    expect(direct.items).toHaveLength(3)
    expect(direct.lines.length).toBeGreaterThan(0)
    expect(staged).toEqual(direct)
  })

  it("a company rule reads the v1-staged row as it reads the MCP tool's for the same item", { timeout: 60_000 }, async () => {
    const s = await seed()
    const viaV1 = await inboxItem(s, await document(s))
    const viaMcp = await inboxItem(s, await document(s))
    const staging = await v1Convert(
      new Request(`http://localhost/api/v1/companies/${s.companyId}/inbox-items/${viaV1}/convert?stage=true`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${s.apiKey}`, 'Content-Type': 'application/json', 'Idempotency-Key': `pg-stage-rule-${++idempotency}` },
        body: JSON.stringify(BODY(s)),
      }),
      { params: Promise.resolve({ companyId: s.companyId, id: viaV1 }) },
    )
    expect(staging.status).toBe(202)
    const tool = tools.find((candidate) => candidate.name === 'gnubok_create_supplier_invoice_from_inbox')!
    await tool.execute({ inbox_item_id: viaMcp, __keyScopes: [] } as never, s.companyId, s.userId, s.supabase as never, { type: 'api_key' } as never)

    const { rows } = await getPool().query<{ item: string; unfit: string | null }>(
      `SELECT params->>'inbox_item_id' AS item, public.supplier_invoice_operation_unfit(params, preview_data) AS unfit
         FROM public.pending_operations WHERE company_id = $1 AND operation_type = 'create_supplier_invoice_from_inbox'`,
      [s.companyId],
    )
    const verdict = Object.fromEntries(rows.map((row) => [row.item, row.unfit]))
    expect(Object.keys(verdict)).toHaveLength(2)
    expect(verdict[viaV1]).not.toBe('unsupported_params')
    expect(verdict[viaV1]).toBe(verdict[viaMcp])
  })
})

describe('an item something books already', () => {
  it.each(DOORS)('%s: refuses a registration verifikat next to the live verifikat its document sits on, and posts nothing', { timeout: 60_000 }, async (door) => {
    const s = await seed()
    const entry = await postedEntry(s)
    const item = await inboxItem(s, await document(s, entry))

    const answer = await convert(s, door, item)

    expect(answer).toMatchObject({ ok: false, code: 'INBOX_ITEM_ALREADY_BOOKED' })
    expect(await invoicesOf(s)).toEqual([])
  })

  it.each(DOORS)('%s: refuses a registration verifikat on an item stamped on a live verifikat', { timeout: 60_000 }, async (door) => {
    const s = await seed()
    const entry = await postedEntry(s)
    const item = await inboxItem(s, await document(s), { stampedOn: entry })

    const answer = await convert(s, door, item)

    expect(answer).toMatchObject({ ok: false, code: 'INBOX_ITEM_ALREADY_BOOKED' })
    expect(await invoicesOf(s)).toEqual([])
  })

  it('an approval refuses what got booked after it was staged, and posts nothing', { timeout: 60_000 }, async () => {
    const s = await seed()
    const documentId = await document(s)
    const item = await inboxItem(s, documentId)
    const tool = tools.find((candidate) => candidate.name === 'gnubok_create_supplier_invoice_from_inbox')!
    const staged = (await tool.execute({ inbox_item_id: item, __keyScopes: [] } as never, s.companyId, s.userId, s.supabase as never, { type: 'api_key' } as never)) as { operation_id: string }
    const entry = await postedEntry(s)
    await getPool().query(`UPDATE public.document_attachments SET journal_entry_id = $2 WHERE id = $1`, [documentId, entry])

    expect(await approve(s, staged.operation_id)).toMatchObject({ ok: false, code: 'INBOX_ITEM_ALREADY_BOOKED' })
    expect(await invoicesOf(s)).toEqual([])
  })

  it.each(DOORS)('%s: converts when the verifikat that held the document is reversed: nothing books the purchase any more', { timeout: 60_000 }, async (door) => {
    const s = await seed()
    const entry = await postedEntry(s)
    const documentId = await document(s, entry)
    const item = await inboxItem(s, documentId)
    await getPool().query(`UPDATE public.journal_entries SET status = 'reversed' WHERE id = $1`, [entry])

    const answer = await convert(s, door, item)

    expect(answer.ok, JSON.stringify(answer.body)).toBe(true)
    // The link is permanent: the document stays where it was.
    const { rows } = await getPool().query<{ journal_entry_id: string }>(`SELECT journal_entry_id FROM public.document_attachments WHERE id = $1`, [documentId])
    expect(rows[0]!.journal_entry_id).toBe(entry)
  })

  it.each(DOORS)('%s: registers with no verifikat under kontantmetoden: the conversion itself posts nothing', { timeout: 60_000 }, async (door) => {
    const s = await seed('cash')
    const entry = await postedEntry(s)
    const documentId = await document(s, entry)
    const item = await inboxItem(s, documentId)

    const answer = await convert(s, door, item)

    expect(answer.ok, JSON.stringify(answer.body)).toBe(true)
    const [invoice] = await invoicesOf(s)
    expect(invoice).toMatchObject({ registration_journal_entry_id: null, document_id: documentId })
    const { rows } = await getPool().query<{ journal_entry_id: string }>(`SELECT journal_entry_id FROM public.document_attachments WHERE id = $1`, [documentId])
    expect(rows[0]!.journal_entry_id).toBe(entry)
  })
})

describe('the other half of the purchase', () => {
  const RECEIPT = { ...READING, documentKind: 'receipt', invoice: { ...READING.invoice, invoiceNumber: null, dueDate: null } }

  it.each(DOORS)('%s: refuses an invoice whose receipt, in the same mail, is booked', { timeout: 60_000 }, async (door) => {
    const s = await seed()
    const entry = await postedEntry(s)
    await inboxItem(s, await document(s, entry), { resendEmailId: 'mail-1', stampedOn: entry, reading: RECEIPT })
    const item = await inboxItem(s, await document(s), { resendEmailId: 'mail-1' })

    const answer = await convert(s, door, item)

    expect(answer.ok).toBe(false)
    expect(await invoicesOf(s)).toEqual([])
  })
})
