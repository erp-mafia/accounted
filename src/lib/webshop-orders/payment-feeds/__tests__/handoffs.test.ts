import { beforeEach, describe, expect, it, vi } from 'vitest'
import { paymentFeedSupplierInvoicesRequestSchema } from '@accounted/connect-contract'
import { createLogger } from '@/lib/logger'
import type { InvoicePaymentBlocks } from '@/lib/payments/batch-service'
import { createFakeDb, type FakeDb } from './fake-db'
import { CONNECT_CONFIG, HANDLE } from './fixtures'

const h = vi.hoisted(() => ({ db: null as unknown as { client: unknown }, blocks: vi.fn(), sandbox: vi.fn(async () => false) }))
vi.mock('@/lib/auth/api-keys', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/api-keys')>()),
  createServiceClientNoCookies: () => h.db.client,
}))
vi.mock('@/lib/payments/batch-service', () => ({ loadInvoicePaymentBlocks: h.blocks }))
vi.mock('@/lib/sandbox/guard', () => ({ isSandboxCompany: h.sandbox }))

import { handOverSupplierInvoices, previewSupplierInvoiceHandoff, takeBackSupplierInvoice } from '../handoffs'

const COMPANY = 'company-1'
const CONNECTION = 'conn-1'
const log = createLogger('test')

const SUPPLIER = {
  id: 'supplier-1',
  name: 'Exempel Verktyg AB',
  org_number: '559012-3456',
  bankgiro: '5050-1055',
  plusgiro: null,
  bank_account: null,
  clearing_number: null,
  account_number: null,
  iban: null,
  bic: null,
  bank_name: null,
  address_line1: null,
  address_line2: null,
  postal_code: null,
  city: null,
  country: 'SE',
}
const ABROAD = {
  ...SUPPLIER,
  id: 'supplier-2',
  name: 'Beispiel GmbH',
  org_number: 'HRB 1234',
  bankgiro: null,
  iban: 'DE89370400440532013000',
  bic: 'COBADEFFXXX',
  bank_name: 'Commerzbank',
  address_line1: 'Beispielweg 1',
  postal_code: '10115',
  city: 'Berlin',
  country: 'DE',
}

function invoice(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    company_id: COMPANY,
    supplier_id: SUPPLIER.id,
    status: 'approved',
    approved_at: '2026-12-02T08:00:00Z',
    invoice_date: '2026-12-01',
    due_date: '2026-12-31',
    remaining_amount: '1250.50',
    currency: 'SEK',
    is_credit_note: false,
    auto_debit: false,
    payment_reference: null,
    supplier_invoice_number: '2041',
    supplier: SUPPLIER,
    ...overrides,
  }
}

const noBlocks = (): InvoicePaymentBlocks => ({
  payeeHolds: new Map(),
  attestBlocked: new Set(),
  paymentBooked: new Map(),
  companyAttests: true,
  inBankPayment: new Set(),
  inPaymentFile: new Map(),
  atProvider: new Map(),
})

type Sent = { path: string; body: { invoices: Array<{ ref: string; reason?: string }> } }
/** A Connect stand-in: `outcome` answers per invoice; a thrown value is a network failure. */
function connect(outcome: (path: string, ref: string) => { done: boolean; refusal: string | null } = () => ({ done: true, refusal: null })) {
  const calls: Sent[] = []
  const fetchImpl = async (url: string, init: RequestInit) => {
    const call = { path: new URL(url).pathname.replace('/api/connect/payment-feeds', ''), body: JSON.parse(init.body as string) } as Sent
    calls.push(call)
    const results = call.body.invoices.map(({ ref }) => ({ ref, ...outcome(call.path, ref) }))
    return new Response(JSON.stringify({ results }), { status: 200 })
  }
  return { calls, deps: { config: CONNECT_CONFIG, fetch: fetchImpl as unknown as typeof fetch } }
}
const offline = { config: CONNECT_CONFIG, fetch: (async () => Promise.reject(new TypeError('fetch failed'))) as unknown as typeof fetch }

let db: FakeDb
const ctx = () => ({ supabase: db.client as never, companyId: COMPANY, userId: 'user-1', log })
const rows = () => db.tables.supplier_invoice_provider_handoffs ?? []
const input = (...ids: string[]) => ({ connection_id: CONNECTION, supplier_invoice_ids: ids })

beforeEach(() => {
  vi.clearAllMocks()
  h.blocks.mockResolvedValue(noBlocks())
  db = createFakeDb({
    payment_feed_connections: [
      { id: CONNECTION, company_id: COMPANY, provider_name: 'Examplepay', status: 'active', accepts: ['supplier_invoices'], connection_handle: HANDLE, next_run_at: '2026-12-20T00:00:00Z' },
    ],
    supplier_invoices: [invoice('si-1'), invoice('si-2', { supplier_id: ABROAD.id, supplier: ABROAD, currency: 'EUR', remaining_amount: 300 })],
    // Columns the database fills in.
    supplier_invoice_provider_handoffs: [],
  })
  const from = db.client.from
  db.client.from = (table: string) => {
    const chain = from(table) as Record<string, unknown>
    if (table !== 'supplier_invoice_provider_handoffs') return chain
    const insert = chain.insert as (row: Record<string, unknown>) => unknown
    chain.insert = (row: Record<string, unknown>) => insert({ status: 'sending', end_reason: null, sent_at: null, ended_at: null, refusal: null, created_at: '2026-12-16T10:00:00Z', ...row })
    return chain
  }
  h.db = db
})

describe('previewSupplierInvoiceHandoff', () => {
  it('says where each invoice would be paid, at home and abroad', async () => {
    const outcome = await previewSupplierInvoiceHandoff(ctx(), input('si-1', 'si-2'))
    expect(outcome).toMatchObject({
      ok: true,
      data: {
        provider_name: 'Examplepay',
        eligible: [
          { id: 'si-1', amount: 1250.5, currency: 'SEK', payee_label: 'BG 5050-1055', reference: '2041' },
          { id: 'si-2', amount: 300, currency: 'EUR', payee_label: 'DE89 3704 0044 0532 0130 00 (COBADEFFXXX)', reference: 'Invoice 2041' },
        ],
        excluded: [],
      },
    })
    expect(rows()).toEqual([])
  })

  it('leaves out, with the reason, what another channel pays or a rule holds back', async () => {
    db.tables.supplier_invoices = ['bank', 'file', 'provider', 'attest', 'booked', 'held'].map((id) => invoice(id)).concat([
      invoice('paid', { status: 'paid', remaining_amount: 0 }),
      invoice('credit', { is_credit_note: true }),
      invoice('debited', { auto_debit: true }),
      invoice('abroad', { currency: 'EUR' }),
      invoice('nowhere', { supplier: { ...SUPPLIER, bankgiro: null } }),
      invoice('unnamed', { supplier_invoice_number: null }),
      invoice('typed', { bank_entered_at: '2026-12-10T08:00:00Z' }),
    ])
    h.blocks.mockResolvedValue({
      ...noBlocks(),
      inBankPayment: new Set(['bank']),
      inPaymentFile: new Map([['file', 'batch-1']]),
      atProvider: new Map([['provider', {}]]),
      attestBlocked: new Set(['attest']),
      paymentBooked: new Set(['booked']),
      payeeHolds: new Map([['held', { hold: 'payee_unconfirmed' }]]),
    } as unknown as InvoicePaymentBlocks)
    const ids = ['bank', 'file', 'provider', 'attest', 'booked', 'held', 'paid', 'credit', 'debited', 'abroad', 'nowhere', 'unnamed', 'typed', 'unknown']
    const outcome = await previewSupplierInvoiceHandoff(ctx(), input(...ids))
    expect(outcome.ok && !outcome.dryRun && Object.fromEntries(outcome.data.excluded.map((e) => [e.id, e.reason]))).toEqual({
      bank: 'in_bank_payment',
      file: 'in_payment_file',
      provider: 'at_payment_provider',
      attest: 'attest_required',
      booked: 'payment_already_booked',
      held: 'payee_unconfirmed',
      paid: 'not_payable',
      credit: 'credit_note',
      debited: 'auto_debit',
      abroad: 'payee_abroad_incomplete',
      nowhere: 'payee_missing',
      unnamed: 'reference_missing',
      typed: 'bank_entered',
      unknown: 'not_found',
    })
  })

  it('needs a live connection that takes invoices, outside the sandbox', async () => {
    db.tables.payment_feed_connections[0].accepts = []
    expect(await previewSupplierInvoiceHandoff(ctx(), input('si-1'))).toMatchObject({ ok: false, code: 'PAYMENT_FEED_TAKES_NO_INVOICES' })
    db.tables.payment_feed_connections[0].status = 'reconnect_required'
    expect(await previewSupplierInvoiceHandoff(ctx(), input('si-1'))).toMatchObject({ ok: false, code: 'PAYMENT_FEED_CONNECTION_NOT_FOUND' })
    h.sandbox.mockResolvedValueOnce(true)
    expect(await previewSupplierInvoiceHandoff(ctx(), input('si-1'))).toMatchObject({ ok: false, code: 'PAYMENT_FEED_SANDBOX_BLOCKED' })
  })
})

describe('handOverSupplierInvoices', () => {
  it('stores each invoice, sends it under its own ref, and answers what the provider holds', async () => {
    const { calls, deps } = connect()
    const outcome = await handOverSupplierInvoices(ctx(), input('si-1', 'si-2'), deps)
    expect(outcome).toEqual({ ok: true, data: { provider_name: 'Examplepay', handed_over: ['si-1', 'si-2'], waiting: [], refused: [] } })
    expect(calls.map((call) => call.path)).toEqual(['/supplier-invoices'])
    expect(paymentFeedSupplierInvoicesRequestSchema.safeParse(calls[0].body).success).toBe(true)
    expect(calls[0].body.invoices.map((i) => i.ref)).toEqual(rows().map((row) => row.id))
    expect(rows()).toMatchObject([
      { supplier_invoice_id: 'si-1', status: 'sent', amount: 1250.5, created_by: 'user-1' },
      { supplier_invoice_id: 'si-2', status: 'sent', currency: 'EUR' },
    ])
  })

  it('cuts a long address between characters, never inside one', async () => {
    db.tables.supplier_invoices = [invoice('si-1', { supplier: { ...SUPPLIER, city: 'x'.repeat(99) + '😀😀' } })]
    const { calls, deps } = connect()
    await handOverSupplierInvoices(ctx(), input('si-1'), deps)
    const city = (calls[0].body.invoices[0] as unknown as { supplier: { city: string } }).supplier.city
    expect([...city]).toHaveLength(100)
    expect(city.endsWith('😀')).toBe(true)
  })

  it('never sends a sole trader’s number, which is the person’s own', async () => {
    db.tables.supplier_invoices = [invoice('si-1', { supplier: { ...SUPPLIER, org_number: '800101-1234' } })]
    const { calls, deps } = connect()
    await handOverSupplierInvoices(ctx(), input('si-1'), deps)
    expect(calls[0].body.invoices[0]).toMatchObject({ supplier: { orgNumber: null } })
    expect(JSON.stringify(calls)).not.toContain('800101')
  })

  it('answers the provider’s refusal of one, frees it, and lets the other go', async () => {
    let first = true
    const { deps } = connect(() => {
      const answer = first ? { done: false, refusal: 'payee_differs' } : { done: true, refusal: null }
      first = false
      return answer
    })
    const outcome = await handOverSupplierInvoices(ctx(), input('si-1', 'si-2'), deps)
    expect(outcome).toMatchObject({ data: { handed_over: ['si-2'], refused: [{ id: 'si-1', reason: 'payee_differs' }] } })
    expect(rows()[0]).toMatchObject({ status: 'refused', refusal: 'payee_differs' })
    expect(rows()[0].ended_at).toBeTruthy()
  })

  it('keeps the invoice covered when the provider can not be reached, and makes the connection due', async () => {
    const outcome = await handOverSupplierInvoices(ctx(), input('si-1'), offline)
    expect(outcome).toMatchObject({ ok: true, data: { handed_over: [], waiting: ['si-1'], refused: [] } })
    expect(rows()[0]).toMatchObject({ status: 'sending', sent_at: null })
    expect(Date.parse(db.tables.payment_feed_connections[0].next_run_at as string)).toBeLessThanOrEqual(Date.now())
  })

  it.each([
    [{ code: '23514', message: 'SI_HANDOFF_REFUSED', details: '{"reason":"in_bank_payment"}' }, 'in_bank_payment'],
    [{ code: '23514', message: 'SI_HANDOFF_REFUSED', details: '{"reason":"same_payment_not_found_at_bank"}' }, 'same_payment_not_found_at_bank'],
    [{ code: '23505', message: 'duplicate key' }, 'at_payment_provider'],
    [{ code: '08006', message: 'connection lost' }, 'store_failed'],
  ])('sends nothing the database did not store: %o', async (error, reason) => {
    db.failNextWrite.supplier_invoice_provider_handoffs = error
    const { calls, deps } = connect()
    expect(await handOverSupplierInvoices(ctx(), input('si-1'), deps)).toMatchObject({ data: { handed_over: [], refused: [{ id: 'si-1', reason }] } })
    expect(calls).toEqual([])
  })
})

describe('takeBackSupplierInvoice', () => {
  const take = { supplier_invoice_id: 'si-1' }

  it('ends it at the provider, and only then here', async () => {
    const { calls, deps } = connect()
    await handOverSupplierInvoices(ctx(), input('si-1'), deps)
    expect(await takeBackSupplierInvoice(ctx(), take, deps)).toEqual({ ok: true, data: { supplier_invoice_id: 'si-1', provider_name: 'Examplepay', taken_back: true } })
    expect(calls.at(-1)).toEqual({ path: '/supplier-invoices/end', body: { invoices: [{ ref: rows()[0].id, reason: 'withdrawn' }] } })
    expect(rows()[0]).toMatchObject({ status: 'ended', end_reason: 'withdrawn' })
  })

  it('stands when the payment has begun there', async () => {
    const { deps } = connect((path) => (path === '/supplier-invoices/end' ? { done: false, refusal: 'payment_under_way' } : { done: true, refusal: null }))
    await handOverSupplierInvoices(ctx(), input('si-1'), deps)
    expect(await takeBackSupplierInvoice(ctx(), take, deps)).toMatchObject({ ok: false, code: 'SI_HANDOFF_PAYMENT_UNDER_WAY' })
    expect(rows()[0]).toMatchObject({ status: 'sent', end_reason: null, refusal: 'payment_under_way' })
  })

  it('stays covered while the provider can not be reached', async () => {
    await handOverSupplierInvoices(ctx(), input('si-1'), connect().deps)
    expect(await takeBackSupplierInvoice(ctx(), take, offline)).toMatchObject({ ok: true, data: { taken_back: false } })
    expect(rows()[0]).toMatchObject({ status: 'ending', end_reason: 'withdrawn' })
  })

  it('sends one the provider never confirmed before ending it: a late first send must find it ended', async () => {
    await handOverSupplierInvoices(ctx(), input('si-1'), offline)
    const { calls, deps } = connect()
    expect(await takeBackSupplierInvoice(ctx(), take, deps)).toMatchObject({ ok: true, data: { taken_back: true } })
    expect(calls.map((call) => call.path)).toEqual(['/supplier-invoices', '/supplier-invoices/end'])
  })

  it('a late answer does not undo an invoice paid here while the take-back was out', async () => {
    await handOverSupplierInvoices(ctx(), input('si-1'), connect().deps)
    const { deps } = connect((path) => {
      // The invoice is matched and paid here while Connect is asked: the database turns the reason to settled.
      if (path === '/supplier-invoices/end') Object.assign(rows()[0], { end_reason: 'settled' })
      return path === '/supplier-invoices/end' ? { done: false, refusal: 'payment_under_way' } : { done: true, refusal: null }
    })
    await takeBackSupplierInvoice(ctx(), take, deps)
    expect(rows()[0]).toMatchObject({ status: 'ending', end_reason: 'settled' })
  })

  it('does not end one the provider has not confirmed receiving, and asks again next time', async () => {
    await handOverSupplierInvoices(ctx(), input('si-1'), offline)
    // The provider answers nothing about the send: it is neither sent nor ended.
    const silent = { config: CONNECT_CONFIG, fetch: (async (url: string) => new Response(JSON.stringify({ results: [] }), { status: 200, headers: { 'x-url': url } })) as unknown as typeof fetch }
    expect(await takeBackSupplierInvoice(ctx(), take, silent)).toMatchObject({ ok: true, data: { taken_back: false } })
    expect(rows()[0]).toMatchObject({ status: 'ending', sent_at: null })
  })

  it('answers when no provider holds the invoice', async () => {
    expect(await takeBackSupplierInvoice(ctx(), take, connect().deps)).toMatchObject({ ok: false, code: 'SI_HANDOFF_NOT_FOUND' })
  })
})
