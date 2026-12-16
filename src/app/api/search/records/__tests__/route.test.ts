import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockRequest, createRowsMockSupabase, parseJsonResponse } from '@/tests/helpers'
import type { ActiveCompanyFacts } from '@/lib/company/active-company'
import type { RecordHit } from '@/lib/navigation/record-search-query'
import type { CompanyRole } from '@/types'
import { formatCurrency } from '@/lib/utils'

const state = vi.hoisted(() => ({
  role: 'member' as CompanyRole | undefined,
  supabase: null as unknown,
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve(state.supabase),
}))

vi.mock('@/lib/company/context', () => ({
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
  getActiveCompanyId: vi.fn(async (_supabase: unknown, _userId: string, facts?: ActiveCompanyFacts) => {
    if (facts && state.role) facts.role = state.role
    return 'company-1'
  }),
}))

import { GET } from '../route'

const PERIOD = '11111111-1111-4111-8111-111111111111'

type Rows = Record<string, Record<string, unknown>[]>

function voucher(id: string, company: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    company_id: company,
    status: 'posted',
    fiscal_period_id: PERIOD,
    voucher_series: 'A',
    voucher_number: 413,
    entry_date: '2026-03-15',
    description: 'Bauhaus',
    source_type: 'manual',
    lines: [
      { account_number: '1930', debit_amount: 0, credit_amount: 1250 },
      { account_number: '5410', debit_amount: 1000, credit_amount: 0 },
      { account_number: '2640', debit_amount: 250, credit_amount: 0 },
    ],
    ...extra,
  }
}

function invoice(id: string, company: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    company_id: company,
    document_type: 'invoice',
    invoice_number: '1023',
    invoice_date: '2026-04-01',
    total: 1999.5,
    currency: 'SEK',
    ore_rounding: null,
    customer: { name: 'Bauhaus Kund AB' },
    ...extra,
  }
}

function supplierInvoice(id: string, company: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    company_id: company,
    supplier_invoice_number: 'F-77',
    fortnox_number: null,
    arrival_number: 12,
    payment_reference: null,
    invoice_date: '2026-05-02',
    total: 640,
    currency: 'SEK',
    ore_rounding: null,
    supplier: { name: 'Bauhaus Byggvaror' },
    ...extra,
  }
}

/** A row of search_documents_by_reading. */
function documentRow(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    file_name: 'IMG_7485.jpg',
    created_at: '2026-11-02T10:00:00Z',
    doc_type: 'receipt',
    journal_entry_id: null,
    supplier_name: 'Bauhaus Sverige AB',
    invoice_number: '1234',
    invoice_date: '2026-11-01',
    total: 640,
    currency: 'SEK',
    ...extra,
  }
}

/** An inbox item as the place read reads it. */
function inboxItem(id: string, documentId: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    company_id: 'company-1',
    document_id: documentId,
    resend_email_id: null,
    status: 'received',
    matched_transaction_id: null,
    created_supplier_invoice_id: null,
    created_journal_entry_id: null,
    routed_to_arkiv_at: null,
    created_at: '2026-11-02T10:00:00Z',
    ...extra,
  }
}

let mock: ReturnType<typeof createRowsMockSupabase>

function setup(rows: Rows) {
  mock = createRowsMockSupabase({
    journal_entries: [],
    cash_accounts: [],
    invoices: [],
    company_settings: [{ company_id: 'company-1', ore_rounding: true }],
    supplier_invoices: [],
    customers: [],
    suppliers: [],
    'rpc:search_documents_by_reading': [],
    invoice_inbox_items: [],
    document_attachments: [],
    transactions: [],
    ...rows,
  })
  mock.supabase.auth.getUser.mockResolvedValue({ data: { user: { id: 'user-1' } }, error: null })
  state.supabase = mock.supabase
}

async function search(params: Record<string, string>) {
  const response = await GET(createMockRequest('/api/search/records', { searchParams: params }), {
    params: Promise.resolve({}),
  })
  return parseJsonResponse<{ data: RecordHit[] }>(response)
}

/** The arguments of every call `method` made on `table`'s reads. */
function callsOn(table: string, method: string): unknown[][] {
  return mock.findCalls(table, method)
}

describe('GET /api/search/records', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    state.role = 'member'
    setup({})
  })

  it('returns 401 when not authenticated, and reads nothing', async () => {
    mock.supabase.auth.getUser.mockResolvedValue({ data: { user: null }, error: null })
    const { status } = await search({ q: 'Bauhaus' })
    expect(status).toBe(401)
    expect(mock.tables()).toEqual([])
  })

  it.each([
    ['a needle under two characters', { q: ' a ' }],
    ['a needle over eighty characters', { q: 'x'.repeat(81) }],
    ['an unknown kind', { q: 'Bauhaus', kinds: 'voucher,receipts' }],
    ['a period that is not a uuid', { q: 'Bauhaus', period: '2026' }],
  ])('returns 400 for %s, and reads nothing', async (_label, params) => {
    const { status } = await search(params)
    expect(status).toBe(400)
    expect(mock.tables()).toEqual([])
  })

  it('refuses the invoicing-only role, and reads nothing', async () => {
    state.role = 'invoicer'
    const { status } = await search({ q: 'Bauhaus' })
    expect(status).toBe(403)
    expect(mock.tables()).toEqual([])
  })

  it('finds a verifikat by its voucher label inside the year in the sidebar', async () => {
    setup({ journal_entries: [voucher('v1', 'company-1')] })
    const { status, body } = await search({ q: 'A 413', kinds: 'voucher', period: PERIOD })

    expect(status).toBe(200)
    expect(body.data).toEqual([
      {
        kind: 'voucher',
        id: 'v1',
        title: 'A413 · Bauhaus',
        subtitle: `2026-03-15 · ${formatCurrency(1250)}`,
        href: '/bookkeeping/v1',
      },
    ])
    expect(callsOn('journal_entries', 'eq')).toEqual(
      expect.arrayContaining([
        ['voucher_number', 413],
        ['voucher_series', 'A'],
        ['fiscal_period_id', PERIOD],
      ]),
    )
  })

  it('finds a verifikat by a bare voucher number in any series', async () => {
    setup({ journal_entries: [voucher('v1', 'company-1', { voucher_series: 'B' })] })
    const { body } = await search({ q: '413', kinds: 'voucher' })

    expect(body.data.map((hit) => hit.title)).toEqual(['B413 · Bauhaus'])
    expect(callsOn('journal_entries', 'eq')).toContainEqual(['voucher_number', 413])
    expect(callsOn('journal_entries', 'eq').some(([column]) => column === 'voucher_series')).toBe(false)
  })

  it('finds a verifikat by its amount only inside one year, through the list search', async () => {
    setup({ journal_entries: [voucher('v1', 'company-1', { voucher_number: 7 })] })
    const { body } = await search({ q: '1 250', kinds: 'voucher', period: PERIOD })

    expect(body.data.map((hit) => hit.id)).toEqual(['v1'])
    const [select] = callsOn('journal_entries', 'select')
    expect(String(select[0])).toContain('amount_match:journal_entry_lines()')
    expect(callsOn('journal_entries', 'or')).toContainEqual([
      'debit_amount.eq.1250,credit_amount.eq.1250',
      { referencedTable: 'amount_match' },
    ])
  })

  it('does not read an amount across every year', async () => {
    setup({ journal_entries: [voucher('v1', 'company-1')] })
    const { body } = await search({ q: '1 250', kinds: 'voucher' })

    expect(body.data).toEqual([])
    expect(mock.tables()).not.toContain('journal_entries')
  })

  it('finds a customer invoice by its customer, with the amount the invoice list shows', async () => {
    setup({ invoices: [invoice('i1', 'company-1')] })
    const { body } = await search({ q: 'Bauhaus', kinds: 'invoice' })

    expect(body.data).toEqual([
      {
        kind: 'invoice',
        id: 'i1',
        title: '1023 · Bauhaus Kund AB',
        // Öresavrundning on: 1 999,50 shows as 2 000.
        subtitle: `2026-04-01 · ${formatCurrency(2000, 'SEK')}`,
        href: '/invoices/i1',
      },
    ])
    expect(callsOn('invoices', 'ilike')).toContainEqual(['customer.name', '%Bauhaus%'])
  })

  it('finds a customer invoice by the OCR reference printed on it, and not one that only ends the same way', async () => {
    setup({
      invoices: [
        invoice('i1', 'company-1', { invoice_number: '1023' }),
        invoice('i2', 'company-1', { invoice_number: '91023' }),
      ],
    })
    // 10231 is invoice 1023's OCR reference (its digits and a Luhn check digit).
    const { body } = await search({ q: '10231', kinds: 'invoice' })

    expect(body.data.map((hit) => hit.id)).toEqual(['i1'])
    const [or] = callsOn('invoices', 'or')
    expect(String(or[0])).toContain('invoice_number.ilike.%1023')
  })

  it('finds a supplier invoice by its supplier', async () => {
    setup({ supplier_invoices: [supplierInvoice('s1', 'company-1')] })
    const { body } = await search({ q: 'Bauhaus', kinds: 'supplier_invoice' })

    expect(body.data).toEqual([
      {
        kind: 'supplier_invoice',
        id: 's1',
        title: 'F-77 · Bauhaus Byggvaror',
        subtitle: `2026-05-02 · ${formatCurrency(640, 'SEK')}`,
        href: '/supplier-invoices/s1',
      },
    ])
  })

  it('finds a supplier invoice by its payment reference', async () => {
    setup({
      supplier_invoices: [
        supplierInvoice('s1', 'company-1', { payment_reference: '4455 6677' }),
        supplierInvoice('s2', 'company-1', { payment_reference: '1234' }),
      ],
    })
    const { body } = await search({ q: '44556677', kinds: 'supplier_invoice' })

    expect(body.data.map((hit) => hit.id)).toEqual(['s1'])
  })

  it('finds customers and suppliers by name, the names that start with the needle first', async () => {
    setup({
      customers: [
        { id: 'c1', company_id: 'company-1', name: 'Stora Bauhaus', org_number: null, archived_at: null },
        { id: 'c2', company_id: 'company-1', name: 'Gammal kund', org_number: null, archived_at: '2025-01-01' },
      ],
      suppliers: [{ id: 'l1', company_id: 'company-1', name: 'Bauhaus AB', org_number: '5566778899', archived_at: null }],
    })
    const { body } = await search({ q: 'bauhaus', kinds: 'customer,supplier' })

    expect(body.data).toEqual([
      { kind: 'supplier', id: 'l1', title: 'Bauhaus AB', subtitle: '556677-8899', href: '/suppliers/l1' },
      { kind: 'customer', id: 'c1', title: 'Stora Bauhaus', subtitle: null, href: '/customers/c1' },
    ])
  })

  it('finds a customer by its org number in the spelling it is stored in', async () => {
    setup({
      customers: [{ id: 'c1', company_id: 'company-1', name: 'Kund AB', org_number: '556677-8899', archived_at: null }],
    })
    const { body } = await search({ q: '5566778899', kinds: 'customer' })

    expect(body.data.map((hit) => hit.id)).toEqual(['c1'])
    expect(callsOn('customers', 'ilike')).toEqual([])
  })

  it("never reads another company's records", async () => {
    setup({
      journal_entries: [voucher('v1', 'company-1'), voucher('v2', 'company-2')],
      invoices: [invoice('i1', 'company-1'), invoice('i2', 'company-2')],
      supplier_invoices: [supplierInvoice('s1', 'company-1'), supplierInvoice('s2', 'company-2')],
      customers: [
        { id: 'c1', company_id: 'company-1', name: 'Bauhaus', org_number: null, archived_at: null },
        { id: 'c2', company_id: 'company-2', name: 'Bauhaus', org_number: null, archived_at: null },
      ],
      suppliers: [
        { id: 'l1', company_id: 'company-1', name: 'Bauhaus', org_number: null, archived_at: null },
        { id: 'l2', company_id: 'company-2', name: 'Bauhaus', org_number: null, archived_at: null },
      ],
    })
    const { status, body } = await search({ q: 'Bauhaus', period: PERIOD })

    expect(status).toBe(200)
    expect(body.data.map((hit) => hit.id).sort()).toEqual(['c1', 'i1', 'l1', 's1', 'v1'])
    // The document search is asked for the active company alone.
    expect(callsOn('rpc:search_documents_by_reading', 'rpc')).toEqual([[expect.objectContaining({ p_company_id: 'company-1' })]])
    // Every read of every table filtered on the active company.
    const reads = mock.tables()
    for (const table of new Set(reads)) {
      const companyFilters = callsOn(table, 'eq').filter(([column]) => column === 'company_id')
      expect(companyFilters, table).toHaveLength(reads.filter((t) => t === table).length)
      expect(companyFilters.every(([, value]) => value === 'company-1'), table).toBe(true)
    }
  })

  it('keeps the kinds that answered when another read fails', async () => {
    setup({
      customers: [{ id: 'c1', company_id: 'company-1', name: 'Bauhaus', org_number: null, archived_at: null }],
    })
    mock.setTable('journal_entries', { error: { message: 'canceling statement due to statement timeout', code: '57014' } })
    const { status, body } = await search({ q: 'Bauhaus', kinds: 'voucher,customer', period: PERIOD })

    expect(status).toBe(200)
    expect(body.data.map((hit) => hit.id)).toEqual(['c1'])
  })

  it('keeps at most eight hits, at least one per group that has any', async () => {
    const many = (make: (id: string) => Record<string, unknown>, prefix: string) =>
      Array.from({ length: 4 }, (_, i) => make(`${prefix}${i}`))
    setup({
      journal_entries: many((id) => voucher(id, 'company-1'), 'v'),
      invoices: many((id) => invoice(id, 'company-1'), 'i'),
      supplier_invoices: many((id) => supplierInvoice(id, 'company-1'), 's'),
      customers: many((id) => ({ id, company_id: 'company-1', name: 'Bauhaus', org_number: null, archived_at: null }), 'c'),
    })
    const { body } = await search({ q: 'Bauhaus', period: PERIOD })

    expect(body.data).toHaveLength(8)
    expect(new Set(body.data.map((hit) => hit.kind))).toEqual(new Set(['voucher', 'invoice', 'supplier_invoice', 'customer']))
  })

  describe('documents', () => {
    const saved = { inkorg: process.env.INKORG_V2_COMPANY_IDS, arkiv: process.env.ARKIV_COMPANY_IDS }
    beforeEach(() => {
      process.env.INKORG_V2_COMPANY_IDS = 'company-1'
      process.env.ARKIV_COMPANY_IDS = 'company-1'
    })
    afterEach(() => {
      for (const [key, value] of [['INKORG_V2_COMPANY_IDS', saved.inkorg], ['ARKIV_COMPANY_IDS', saved.arkiv]] as const) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    })

    it('finds a document by the seller read off it, and opens it on the verifikat it became', async () => {
      setup({
        'rpc:search_documents_by_reading': [documentRow('d1')],
        invoice_inbox_items: [inboxItem('item-1', 'd1', { created_journal_entry_id: 'je-9' })],
        document_attachments: [{ id: 'd1', company_id: 'company-1', file_name: 'IMG_7485.jpg', journal_entry_id: null }],
        journal_entries: [{ id: 'je-9', company_id: 'company-1', voucher_series: 'A', voucher_number: 7, status: 'posted' }],
      })
      const { status, body } = await search({ q: 'Bauhaus', kinds: 'document' })

      expect(status).toBe(200)
      expect(body.data).toEqual([
        {
          kind: 'document',
          id: 'd1',
          title: 'Kvitto Bauhaus Sverige AB',
          subtitle: formatCurrency(640, 'SEK'),
          href: '/bookkeeping/je-9',
          place: { kind: 'voucher', voucher: 'A7' },
        },
      ])
      expect(callsOn('rpc:search_documents_by_reading', 'rpc')).toEqual([
        [{ p_company_id: 'company-1', p_pattern: '%Bauhaus%', p_amount: null, p_limit: 10 }],
      ])
    })

    it('opens a document still in the inbox in the Inkorg, and one Arkiv took in Dokument', async () => {
      setup({
        'rpc:search_documents_by_reading': [documentRow('d1'), documentRow('d2', { created_at: '2026-10-01T10:00:00Z', doc_type: 'bank_statement' })],
        invoice_inbox_items: [inboxItem('item-1', 'd1'), inboxItem('item-2', 'd2', { routed_to_arkiv_at: '2026-10-02T10:00:00Z' })],
      })
      const { body } = await search({ q: 'Bauhaus', kinds: 'document' })

      expect(body.data.map((hit) => [hit.id, hit.href, hit.place])).toEqual([
        ['d1', '/inkorg?fokus=item-1', { kind: 'inbox', voucher: null }],
        ['d2', '/arkiv/dokument/d2', { kind: 'document', voucher: null }],
      ])
    })

    it('leaves out a document the company has no page for', async () => {
      delete process.env.ARKIV_COMPANY_IDS
      setup({ 'rpc:search_documents_by_reading': [documentRow('d1')] })
      const { body } = await search({ q: 'Bauhaus', kinds: 'document' })
      expect(body.data).toEqual([])
    })

    it('titles a document found by its file name with that name', async () => {
      setup({
        'rpc:search_documents_by_reading': [documentRow('d1')],
        invoice_inbox_items: [inboxItem('item-1', 'd1')],
      })
      const { body } = await search({ q: 'img_7485', kinds: 'document' })
      expect(body.data.map((hit) => hit.title)).toEqual(['IMG_7485.jpg'])
    })

    it('reads an amount at any length, and a word only from three characters', async () => {
      setup({})
      await search({ q: '12', kinds: 'document' })
      expect(callsOn('rpc:search_documents_by_reading', 'rpc')).toEqual([[expect.objectContaining({ p_pattern: null, p_amount: 12 })]])

      setup({})
      await search({ q: 'ab', kinds: 'document' })
      expect(callsOn('rpc:search_documents_by_reading', 'rpc')).toEqual([])
    })

    it('keeps the other kinds when the document search fails', async () => {
      setup({ customers: [{ id: 'c1', company_id: 'company-1', name: 'Bauhaus', org_number: null, archived_at: null }] })
      mock.setTable('rpc:search_documents_by_reading', { data: null, error: { message: 'canceling statement due to statement timeout', code: '57014' } })
      const { status, body } = await search({ q: 'Bauhaus', kinds: 'customer,document' })
      expect(status).toBe(200)
      expect(body.data.map((hit) => hit.id)).toEqual(['c1'])
    })
  })
})
