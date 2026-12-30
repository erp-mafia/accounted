/**
 * invoice.created is one event whichever door made the invoice: webhooks and
 * GET /api/events hand its `invoice` to outside systems. bulk-create sent the
 * twelve columns of its own answer, so a receiver got an invoice without rows
 * from this door and a whole one from POST /invoices.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/auth/api-keys', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/api-keys')>()),
  validateApiKey: async () => ({
    userId: 'user-1',
    companyId: COMPANY_ID,
    apiKeyId: 'ak_1',
    apiKeyName: 'CI key',
    scopes: ['invoices:write'],
    mode: 'live',
  }),
  createServiceClientNoCookies: vi.fn(),
}))

import { INVOICE_FULL_COLUMNS, INVOICE_ITEM_FULL_COLUMNS } from '@/lib/api/v1/invoice-columns'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { eventBus } from '@/lib/events'
import { createTableMockSupabase, makeCustomer } from '@/tests/helpers'
import { rowAsSelected } from '@/tests/row-as-selected'
import { POST as createInvoice } from '../../route'
import { POST as bulkCreate } from '../route'

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const CUSTOMER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

type Row = Record<string, unknown>
type Chain = { method: string; args: unknown[] }[]

const emptyRow = (columns: string): Row => Object.fromEntries(columns.split(', ').map((column) => [column, null]))
const argOf = (chain: Chain, method: string) => chain.find((call) => call.method === method)?.args[0]

/** Stores what the door inserts and answers each select with the columns it names, as PostgREST does. */
function database({ refuseRow }: { refuseRow?: string } = {}) {
  const invoices: Row[] = []
  const rows: Row[] = []
  return createTableMockSupabase({
    company_members: { data: { company_id: COMPANY_ID, role: 'owner' } },
    company_settings: { data: { vat_registered: true, accounting_method: 'accrual' } },
    customers: { data: makeCustomer({ id: CUSTOMER_ID, customer_type: 'swedish_business', country: 'SE' }) },
    invoices: (chain) => {
      const inserted = argOf(chain, 'insert') as Row | undefined
      if (inserted) {
        invoices.push({ ...emptyRow(INVOICE_FULL_COLUMNS), status: 'draft', ...inserted, id: `invoice-${invoices.length + 1}` })
      }
      const id = chain.find((call) => call.method === 'eq' && call.args[0] === 'id')?.args[1]
      const stored = inserted ? invoices.at(-1)! : invoices.find((invoice) => invoice.id === id)!
      const embedded = /items:invoice_items\(([^)]*)\)/.exec(String(argOf(chain, 'select')))?.[1]
      const items = rows
        .filter((row) => row.invoice_id === stored.id)
        .map((row) => rowAsSelected([{ method: 'select', args: [embedded] }], row))
      return { data: rowAsSelected(chain, { ...stored, items }) }
    },
    invoice_items: (chain) => {
      const inserted = argOf(chain, 'insert') as Row[]
      if (inserted.some((row) => row.description === refuseRow)) return { error: { code: '23514', message: 'refused' } }
      const added = inserted.map((row, i) => ({
        ...emptyRow(INVOICE_ITEM_FULL_COLUMNS),
        ...row,
        id: `row-${rows.length + i + 1}`,
      }))
      rows.push(...added)
      return { data: argOf(chain, 'select') ? added.map((row) => rowAsSelected(chain, row)) : null }
    },
  })
}

const invoiceOf = (...descriptions: string[]) => ({
  customer_id: CUSTOMER_ID,
  invoice_date: '2026-05-12',
  due_date: '2026-06-11',
  delivery_date: '2026-05-08',
  currency: 'SEK',
  your_reference: 'Anna',
  notes: 'Tack',
  items: descriptions.map((description) => ({
    description,
    quantity: 3,
    unit: 'tim',
    unit_price: 1234.5,
    discount_percent: 10,
    vat_rate: 25,
  })),
})

const emit = vi.spyOn(eventBus, 'emit')

/** Post to one door: its answer, and the invoice of every invoice.created it sent. */
async function post(door: typeof createInvoice | typeof bulkCreate, body: unknown, db = database()) {
  emit.mockClear()
  vi.mocked(createServiceClientNoCookies).mockReturnValue(db.supabase as never)
  const response = await door(
    new Request(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-fixture-not-a-real-key',
        'Content-Type': 'application/json',
        'Idempotency-Key': 'idem1234-6060-4abc-8def-1234567890ab',
      },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ companyId: COMPANY_ID }) },
  )
  const answer = await response.json()
  expect(response.ok, JSON.stringify(answer)).toBe(true)
  const sent = emit.mock.calls.flatMap(([event]) =>
    event.type === 'invoice.created' ? [event.payload.invoice as unknown as Row & { items: Row[] }] : [],
  )
  return { data: answer.data, sent }
}

beforeEach(() => {
  emit.mockResolvedValue(undefined as never)
})
afterEach(() => {
  eventBus.clear()
})

describe('invoice.created from bulk-create', () => {
  it('carries the invoice POST /invoices sends for the same body, rows and all', async () => {
    const single = await post(createInvoice, invoiceOf('Konsultation', 'Resa'))
    const bulk = await post(bulkCreate, { invoices: [invoiceOf('Konsultation', 'Resa')] })

    expect(single.sent).toHaveLength(1)
    expect(single.sent[0].items.map((row) => row.description)).toEqual(['Konsultation', 'Resa'])
    expect(bulk.sent).toEqual(single.sent)
  })

  it('carries the rows of its own invoice, and is not sent for an item that failed', async () => {
    const { data, sent } = await post(
      bulkCreate,
      { invoices: [invoiceOf('A'), invoiceOf('Refused'), invoiceOf('B', 'C')] },
      database({ refuseRow: 'Refused' }),
    )

    expect(data.summary).toEqual({ total: 3, succeeded: 2, failed: 1 })
    expect(sent.map((invoice) => invoice.items?.map((row) => row.description))).toEqual([['A'], ['B', 'C']])
  })

  it('leaves the answer of bulk-create at its own twelve columns', async () => {
    const { data } = await post(bulkCreate, { invoices: [invoiceOf('A')] })

    expect(Object.keys(data.results[0].data).sort()).toEqual([
      'created_at',
      'currency',
      'customer_id',
      'document_type',
      'due_date',
      'id',
      'invoice_date',
      'invoice_number',
      'status',
      'subtotal',
      'total',
      'vat_amount',
    ])
  })
})
