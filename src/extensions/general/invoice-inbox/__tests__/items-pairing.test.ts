/**
 * GET /items: an invoice and its receipt from the same arrival are one
 * purchase (lib/inkorg/pairs.ts). Each row says which one it came with.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/transactions/inbox-underlag', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/transactions/inbox-underlag')>()),
  resolveBookedJournalEntryIds: vi.fn().mockResolvedValue(new Map()),
}))
vi.mock('@/lib/vendor-logos/read', () => ({ vendorLogoUrls: vi.fn().mockResolvedValue(new Map()) }))

import { invoiceInboxExtension } from '@/extensions/general/invoice-inbox'
import { createTableMockSupabase, createMockRequest, makeInvoiceInboxItem, parseJsonResponse, testRoutes, type TableMockResolver } from '@/tests/helpers'
import type { ExtensionContext } from '@/lib/extensions/types'

const route = testRoutes(invoiceInboxExtension).find((r) => r.method === 'GET' && r.path === '/items')!

function buildCtx(supabase: unknown): ExtensionContext {
  return {
    userId: 'user-1',
    companyId: 'company-1',
    extensionId: 'invoice-inbox',
    supabase: supabase as ExtensionContext['supabase'],
    emit: vi.fn(),
    settings: { get: vi.fn(), set: vi.fn() },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as ExtensionContext['log'],
    services: {},
  } as unknown as ExtensionContext
}

const INVOICE_READ = {
  documentKind: 'supplier_invoice',
  supplier: { name: 'X Corp.' },
  invoice: { invoiceNumber: 'J0LVRPBD-0003', invoiceDate: '2026-10-03', dueDate: '2026-10-03', currency: 'SEK' },
  totals: { total: 83 },
}
const RECEIPT_READ = {
  documentKind: 'receipt',
  supplier: { name: 'X Corp.' },
  invoice: { invoiceNumber: 'J0LVRPBD-0003', invoiceDate: '2026-10-03', currency: 'SEK' },
  totals: { total: 83 },
  payment: { method: 'card', cardLast4: '3667' },
}

const invoice = (overrides: Record<string, unknown> = {}) =>
  makeInvoiceInboxItem({ id: 'invoice', source: 'email', resend_email_id: 'mail-x', document_id: 'doc-i', extracted_data: INVOICE_READ as never, ...overrides })
const receipt = (overrides: Record<string, unknown> = {}) =>
  makeInvoiceInboxItem({ id: 'receipt', source: 'email', resend_email_id: 'mail-x', document_id: 'doc-r', extracted_data: RECEIPT_READ as never, ...overrides })

function list(
  rows: unknown[],
  arrivals: TableMockResolver | { data: unknown; error?: unknown } = { data: [] },
  supplierInvoices: Array<{ id: string; status: string; registration_journal_entry_id?: string | null; payment_journal_entry_id?: string | null }> = [],
  journalEntries: Array<{ id: string; voucher_series: string; voucher_number: number; fiscal_period?: unknown; [column: string]: unknown }> = [],
) {
  return createTableMockSupabase({
    invoice_inbox_items: (calls) => (calls.some((c) => c.method === 'range') ? { data: rows } : { data: [] }),
    arrival_outputs: arrivals,
    supplier_invoices: { data: supplierInvoices },
    journal_entries: { data: journalEntries },
  })
}

type Row = { id: string; pairing: Record<string, unknown> | null }

beforeEach(() => vi.clearAllMocks())

async function read(supabase: unknown): Promise<Record<string, Row>> {
  const { status, body } = await parseJsonResponse<{ data: { items: Row[] } }>(
    await route.handler(createMockRequest('/items', { method: 'GET' }), buildCtx(supabase)),
  )
  expect(status).toBe(200)
  return Object.fromEntries(body.data.items.map((i) => [i.id, i]))
}

describe('GET /items: invoice and receipt pairs', () => {
  it('pairs the invoice and the receipt of one mail', async () => {
    const { supabase, findCalls } = list([invoice(), receipt(), makeInvoiceInboxItem({ id: 'alone' })])
    const byId = await read(supabase)
    expect(byId.invoice.pairing).toEqual({ role: 'invoice', receipt_item_id: 'receipt', basis: 'invoice_number' })
    expect(byId.receipt.pairing).toEqual({ role: 'receipt', invoice_item_id: 'invoice', basis: 'invoice_number' })
    expect(byId.alone.pairing).toBeNull()
    // The arrivals of the open invoices and receipts only, in this company.
    expect(findCalls('arrival_outputs', 'in')).toEqual([['output_id', ['invoice', 'receipt']]])
    expect(findCalls('arrival_outputs', 'eq')).toContainEqual(['company_id', 'company-1'])
  })

  it('pairs through a shared arrival', async () => {
    const { supabase } = list(
      [invoice({ resend_email_id: null }), receipt({ resend_email_id: null })],
      { data: [{ arrival_id: 'arr-1', output_id: 'invoice' }, { arrival_id: 'arr-1', output_id: 'receipt' }] },
    )
    const byId = await read(supabase)
    expect(byId.receipt.pairing).toMatchObject({ role: 'receipt', invoice_item_id: 'invoice' })
  })

  it('does not pair a receipt from another mail, nor a booked invoice', async () => {
    expect((await read(list([invoice(), receipt({ resend_email_id: 'other' })]).supabase)).invoice.pairing).toBeNull()
    expect((await read(list([invoice({ created_supplier_invoice_id: 'si-1' }), receipt()]).supabase)).receipt.pairing).toBeNull()
  })

  it('keeps the receipt with its invoice registered and still unpaid, off the queue, until the payment is booked', async () => {
    const { supabase, findCalls } = list([invoice({ created_supplier_invoice_id: 'si-1' }), receipt()], { data: [] }, [{ id: 'si-1', status: 'registered' }])
    const byId = await read(supabase)
    expect(byId.invoice.pairing).toEqual({ role: 'invoice', receipt_item_id: 'receipt', basis: 'invoice_number' })
    expect(byId.receipt.pairing).toEqual({ role: 'receipt', invoice_item_id: 'invoice', basis: 'invoice_number' })
    // Only the registered invoices' supplier invoices, in this company.
    expect(findCalls('supplier_invoices', 'in')).toContainEqual(['id', ['si-1']])
    expect(findCalls('supplier_invoices', 'eq')).toContainEqual(['company_id', 'company-1'])
  })

  it('reads no supplier invoice when no open receipt could pair', async () => {
    const { supabase, findCalls } = list([invoice({ created_supplier_invoice_id: 'si-1' })], { data: [] }, [{ id: 'si-1', status: 'registered' }])
    await read(supabase)
    expect(findCalls('supplier_invoices', 'select')).toEqual([])
  })
})

describe('GET /items: an open half whose other half is booked already', () => {
  const ENTRY = { id: 'je-12', voucher_series: 'A', voucher_number: 12, fiscal_period: { is_closed: false, locked_at: null } }

  it('the invoice still open, its receipt booked: the invoice is the booking\'s companion, with its verifikat', async () => {
    const { supabase } = list([invoice(), receipt({ created_journal_entry_id: 'je-12' })], { data: [] }, [], [ENTRY])
    const byId = await read(supabase)
    expect(byId.invoice.pairing).toEqual({
      role: 'booked_companion',
      booked_item_id: 'receipt',
      booked_kind: 'receipt',
      basis: 'invoice_number',
      journal_entry_id: 'je-12',
      voucher: 'A12',
      locked: false,
    })
    // The booked half itself carries nothing.
    expect(byId.receipt.pairing).toBeNull()
  })

  it('the receipt still open, its invoice registered and paid: the receipt rides on the payment\'s verifikat', async () => {
    const { supabase } = list(
      [invoice({ created_supplier_invoice_id: 'si-1' }), receipt()],
      { data: [] },
      [{ id: 'si-1', status: 'paid', payment_journal_entry_id: 'je-12' }],
      [ENTRY],
    )
    const byId = await read(supabase)
    expect(byId.receipt.pairing).toMatchObject({ role: 'booked_companion', booked_item_id: 'invoice', booked_kind: 'invoice', voucher: 'A12', locked: false })
  })

  it('says so when the booked half\'s verifikat sits in a locked period', async () => {
    const locked = { ...ENTRY, fiscal_period: { is_closed: false, locked_at: '2026-10-10T00:00:00Z' } }
    const { supabase } = list([invoice(), receipt({ created_journal_entry_id: 'je-12' })], { data: [] }, [], [locked])
    const byId = await read(supabase)
    expect(byId.invoice.pairing).toMatchObject({ role: 'booked_companion', journal_entry_id: 'je-12', locked: true })
  })

  it('pairs nothing when the amounts differ, the booked half came in another mail, or it is registered and credited', async () => {
    const differ = await read(list([invoice(), receipt({ created_journal_entry_id: 'je-12', extracted_data: { ...RECEIPT_READ, totals: { total: 90 } } as never })], { data: [] }, [], [ENTRY]).supabase)
    expect(differ.invoice.pairing).toBeNull()
    const elsewhere = await read(list([invoice(), receipt({ created_journal_entry_id: 'je-12', resend_email_id: 'other' })], { data: [] }, [], [ENTRY]).supabase)
    expect(elsewhere.invoice.pairing).toBeNull()
    const credited = await read(list([invoice({ created_supplier_invoice_id: 'si-1' }), receipt()], { data: [] }, [{ id: 'si-1', status: 'credited' }]).supabase)
    expect(credited.receipt.pairing).toBeNull()
  })

  it('answers the list without pairs when the arrivals cannot be read', async () => {
    const byId = await read(list([invoice(), receipt()], { data: null, error: { message: 'boom' } }).supabase)
    expect(byId.invoice.pairing).toBeNull()
    expect(byId.receipt.pairing).toBeNull()
  })
})

describe('GET /items: the card number read off a receipt (crm#1534)', () => {
  const cardRead = (id: string, cardLast4: string) =>
    makeInvoiceInboxItem({ id, document_id: `doc-${id}`, extracted_data: { ...RECEIPT_READ, payment: { method: 'card', cardLast4 } } as never })

  it('says per row whether the read number is one of the company\'s own cards, never snapping a near one', async () => {
    const statement: TableMockResolver = (calls) => {
      const or = calls.find((c) => c.method === 'or')
      // The company's bank rows print K3667 only.
      return { data: or && String(or.args[0]).includes('3667') ? [{ merchant_name: null, description: 'X CORP. PAID FEATURES K3667', original_description: null }] : [] }
    }
    const { supabase, findCalls } = createTableMockSupabase({
      invoice_inbox_items: (calls) => (calls.some((c) => c.method === 'range') ? { data: [cardRead('known', '3667'), cardRead('misread', '3664'), makeInvoiceInboxItem({ id: 'none' })] } : { data: [] }),
      arrival_outputs: { data: [] },
      cash_accounts: { data: [] },
      transactions: statement,
    })
    const byId = (await read(supabase)) as unknown as Record<string, { payment_card_known: boolean | null }>
    expect(byId.known.payment_card_known).toBe(true)
    expect(byId.misread.payment_card_known).toBe(false)
    expect(byId.none.payment_card_known).toBeNull()
    // The known cards' read; a purchase paid with a known card then reads the payment accounts (card-payment).
    expect(findCalls('cash_accounts', 'select')[0]).toEqual(['card_last4'])
    expect(findCalls('cash_accounts', 'eq')[0]).toEqual(['company_id', 'company-1'])
    expect(findCalls('cash_accounts', 'eq')).not.toContainEqual(['kind', 'card'])
  })

  it('a check that cannot be read shows every number as read, and the list still answers', async () => {
    const { supabase } = createTableMockSupabase({
      invoice_inbox_items: (calls) => (calls.some((c) => c.method === 'range') ? { data: [cardRead('known', '3667')] } : { data: [] }),
      arrival_outputs: { data: [] },
      cash_accounts: { data: null, error: { message: 'boom' } },
    })
    const byId = (await read(supabase)) as unknown as Record<string, { payment_card_known: boolean | null }>
    expect(byId.known.payment_card_known).toBe(false)
  })
})

describe('GET /items: pages of one supplier invoice', () => {
  // A paper invoice photographed a page at a time, uploaded separately: the
  // total is read on one page only (agent feedback 2026-11-06).
  const PAGE_READ = {
    documentKind: 'supplier_invoice',
    supplier: { name: 'Bygg AB' },
    invoice: { invoiceNumber: 'F1001', invoiceDate: '2026-09-15', currency: 'SEK' },
    totals: { total: null },
  }
  const page = (id: string, overrides: Record<string, unknown> = {}, total: number | null = null) =>
    makeInvoiceInboxItem({ id, document_id: `doc-${id}`, kind_hint: 'receipt', extracted_data: { ...PAGE_READ, totals: { total } } as never, ...overrides })

  it('names the other page on each open row, and the registered page once it is registered', async () => {
    const open = await read(list([page('p1'), page('p2', {}, 1250), makeInvoiceInboxItem({ id: 'alone' })]).supabase) as unknown as Record<string, { same_invoice: unknown }>
    expect(open.p1.same_invoice).toEqual({ item_ids: ['p2'], handled_item_id: null })
    expect(open.p2.same_invoice).toEqual({ item_ids: ['p1'], handled_item_id: null })
    expect(open.alone.same_invoice).toBeNull()

    const registered = await read(list([page('p1'), page('p2', { created_supplier_invoice_id: 'si-1' }, 1250)]).supabase) as unknown as Record<string, { same_invoice: unknown }>
    expect(registered.p1.same_invoice).toEqual({ item_ids: ['p2'], handled_item_id: 'p2' })
    expect(registered.p2.same_invoice).toBeNull()
  })

  it('names the verifikat the copy is booked on already', async () => {
    const { supabase } = list(
      [page('copy', {}, 1250), page('booked', { created_supplier_invoice_id: 'si-1' }, 1250)],
      { data: [] },
      [{ id: 'si-1', status: 'registered', registration_journal_entry_id: 'je-1', payment_journal_entry_id: null }],
      [{
        id: 'je-1', status: 'posted', source_type: 'supplier_invoice_registered', entry_date: '2026-09-16', description: 'Bygg AB', voucher_series: 'B', voucher_number: 7,
        lines: [{ account_number: '5410', debit_amount: 1250, credit_amount: 0 }, { account_number: '2440', debit_amount: 0, credit_amount: 1250 }],
      }],
    )
    const byId = (await read(supabase)) as unknown as Record<string, { same_invoice: unknown; same_purchase: unknown }>
    expect(byId.copy.same_invoice).toEqual({ item_ids: ['booked'], handled_item_id: 'booked', handled_voucher: 'B7' })
    expect(byId.copy.same_purchase).toEqual({ item_id: 'booked', booked: true, basis: 'number', voucher: 'B7' })
  })

  it('names the verifikat of the receipt an invoice was booked through', async () => {
    const { supabase } = list(
      [invoice({ id: 'copy', resend_email_id: 'mail-y', document_id: 'doc-c' }), invoice(), receipt({ created_journal_entry_id: 'je-1' })],
      { data: [] },
      [],
      [{ id: 'je-1', status: 'posted', source_type: 'manual', entry_date: '2026-10-04', description: 'X Corp.', voucher_series: 'A', voucher_number: 12, lines: [] }],
    )
    const byId = (await read(supabase)) as unknown as Record<string, { same_invoice: unknown }>
    expect(byId.copy.same_invoice).toEqual({ item_ids: ['invoice'], handled_item_id: 'invoice', handled_voucher: 'A12' })
  })
})
