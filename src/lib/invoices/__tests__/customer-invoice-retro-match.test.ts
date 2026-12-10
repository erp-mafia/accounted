import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createTableMockSupabase, makeCustomer, makeInvoice, makeTransaction } from '@/tests/helpers'
import type { Invoice, Transaction } from '@/types'

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))
vi.mock('@/lib/auth/api-keys', () => ({ createServiceClientNoCookies: vi.fn() }))
vi.mock('@/lib/invoices/match-log', () => ({ logMatchEvent: vi.fn() }))
vi.mock('@/lib/invoices/invoice-matching', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/invoices/invoice-matching')>()),
  loadInvoiceMatchPool: vi.fn(),
}))

import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { logMatchEvent } from '@/lib/invoices/match-log'
import { loadInvoiceMatchPool } from '@/lib/invoices/invoice-matching'
import { handleCustomerInvoiceRetroMatch } from '../customer-invoice-retro-match'

const mockServiceClient = vi.mocked(createServiceClientNoCookies)
const mockLogMatch = vi.mocked(logMatchEvent)
const mockLoadPool = vi.mocked(loadInvoiceMatchPool)

const COMPANY = 'company-1'
const customer = makeCustomer({ id: 'customer-1', name: 'Konsultbolaget AB' })

/** A received self-billing invoice: no number of ours, the customer's in external_invoice_number. */
function selfBilled(overrides: Partial<Invoice> = {}): Invoice & { customer: typeof customer } {
  return {
    ...makeInvoice({
      id: 'inv-self',
      invoice_number: null as unknown as string,
      status: 'sent',
      invoice_date: '2026-12-07',
      due_date: '2026-12-07',
      total: 62500,
      remaining_amount: 62500,
      ...overrides,
    }),
    external_invoice_number: 'SB-118',
    is_self_billed: true,
    customer,
  } as Invoice & { customer: typeof customer }
}

/** The customer's payment, booked by nobody, that arrived before the invoice was registered. */
function payment(overrides: Partial<Transaction> = {}): Transaction {
  return makeTransaction({
    id: 'tx-pay',
    date: '2026-12-03',
    amount: 62500,
    description: 'BG INBET KONSULTBOLAGET AB',
    original_description: 'BG INBET KONSULTBOLAGET AB',
    merchant_name: null,
    reference: null,
    ...overrides,
  } as Partial<Transaction>)
}

type ChainCall = { method: string; args: unknown[] }
const asFilters = (chain: ChainCall[]) => chain.map((c) => [c.method, ...c.args])

/**
 * Service-role client stand-in on the shared table mock: each table answers
 * its queue in order (the transactions table: the two claimed counts, then
 * the suggestion write), and every write's filters and every row read are kept.
 */
function makeClient(queues: Record<string, Array<{ data?: unknown; error?: unknown; count?: number | null }>>) {
  const updates: Array<{ values: unknown; filters: unknown[][] }> = []
  const rowReads: unknown[][][] = []
  const tx = [...(queues.transactions ?? [])]
  const rows = [...(queues.open_bank_rows ?? [])]
  const mock = createTableMockSupabase({
    invoices: queues.invoices ?? [],
    transactions: (chain: ChainCall[]) => {
      const update = chain.find((c) => c.method === 'update')
      if (update) updates.push({ values: update.args[0], filters: asFilters(chain) })
      return (tx.shift() ?? { data: null }) as never
    },
    open_bank_rows: (chain: ChainCall[]) => {
      rowReads.push(asFilters(chain))
      return (rows.shift() ?? { data: [] }) as never
    },
  })
  return { client: mock.supabase as never, tables: mock.tables, updates, rowReads }
}

const event = (invoice: Partial<Invoice>) => ({
  invoice: invoice as Invoice,
  userId: 'user-1',
  companyId: COMPANY,
})

beforeEach(() => {
  vi.clearAllMocks()
})

describe('handleCustomerInvoiceRetroMatch', () => {
  it('suggests the payment that arrived before a self-billed invoice was registered', async () => {
    const invoice = selfBilled()
    const { client, updates } = makeClient({
      invoices: [{ data: invoice, error: null }],
      transactions: [{ count: 0, error: null }, { count: 0, error: null }, { data: [{ id: 'tx-pay' }], error: null }],
      open_bank_rows: [{ data: [payment()], error: null }],
    })
    mockServiceClient.mockReturnValue(client)
    mockLoadPool.mockResolvedValue({ invoices: [invoice] })

    await handleCustomerInvoiceRetroMatch(event(invoice))

    expect(updates).toHaveLength(1)
    expect(updates[0].values).toEqual({ potential_invoice_id: 'inv-self' })
    // A suggestion, never a link: the person confirms the match.
    expect(updates[0].values).not.toHaveProperty('invoice_id')
    expect(updates[0].filters).toEqual(
      expect.arrayContaining([
        ['eq', 'id', 'tx-pay'],
        ['eq', 'company_id', COMPANY],
        ['is', 'invoice_id', null],
        ['is', 'potential_invoice_id', null],
      ]),
    )
    expect(mockLogMatch).toHaveBeenCalledWith(client, 'user-1', 'tx-pay', 'auto_suggested', expect.objectContaining({ invoiceId: 'inv-self' }))
  })

  it('reads only open income rows that no pass suggested anything for, from 90 days before the invoice', async () => {
    const invoice = selfBilled()
    const { client, rowReads } = makeClient({
      invoices: [{ data: invoice, error: null }],
      transactions: [{ count: 0, error: null }, { count: 0, error: null }],
      open_bank_rows: [{ data: [], error: null }],
    })
    mockServiceClient.mockReturnValue(client)

    await handleCustomerInvoiceRetroMatch(event(invoice))

    expect(rowReads).toHaveLength(1)
    expect(rowReads[0]).toEqual(
      expect.arrayContaining([
        ['eq', 'company_id', COMPANY],
        ['gt', 'amount', 0],
        ['is', 'invoice_id', null],
        ['is', 'potential_invoice_id', null],
        ['is', 'potential_supplier_invoice_id', null],
        ['is', 'potential_journal_entry_id', null],
        ['is', 'potential_rot_rut_payout_request_id', null],
        ['is', 'potential_match_method', null],
        ['gte', 'date', '2026-09-08'],
      ]),
    )
    expect(mockLoadPool).not.toHaveBeenCalled()
  })

  it('does nothing for a draft, without reading anything', async () => {
    await handleCustomerInvoiceRetroMatch(event(makeInvoice({ status: 'draft' })))
    expect(mockServiceClient).not.toHaveBeenCalled()
  })

  it('adds no competing suggestion when a row already points at the invoice', async () => {
    const invoice = selfBilled()
    const { client, updates, tables } = makeClient({
      invoices: [{ data: invoice, error: null }],
      transactions: [{ count: 0, error: null }, { count: 1, error: null }],
    })
    mockServiceClient.mockReturnValue(client)

    await handleCustomerInvoiceRetroMatch(event(invoice))

    expect(tables()).not.toContain('open_bank_rows')
    expect(updates).toHaveLength(0)
  })

  it('leaves a tie to the person: another open invoice of the same customer and amount', async () => {
    const invoice = selfBilled()
    const twin = selfBilled({ id: 'inv-twin' })
    const { client, updates } = makeClient({
      invoices: [{ data: invoice, error: null }],
      transactions: [{ count: 0, error: null }, { count: 0, error: null }],
      open_bank_rows: [{ data: [payment()], error: null }],
    })
    mockServiceClient.mockReturnValue(client)
    mockLoadPool.mockResolvedValue({ invoices: [invoice, twin] })

    await handleCustomerInvoiceRetroMatch(event(invoice))

    expect(updates).toHaveLength(0)
    expect(mockLogMatch).not.toHaveBeenCalled()
  })

  it('does not suggest a row the forward match gives to another invoice', async () => {
    const invoice = selfBilled()
    // The payer named invoice 1043 by its number in the reference field.
    const named = { ...makeInvoice({ id: 'inv-1043', invoice_number: '1043', status: 'sent', total: 62500, remaining_amount: 62500 }), customer }
    const { client, updates } = makeClient({
      invoices: [{ data: invoice, error: null }],
      transactions: [{ count: 0, error: null }, { count: 0, error: null }],
      open_bank_rows: [{ data: [payment({ reference: '1043' } as Partial<Transaction>)], error: null }],
    })
    mockServiceClient.mockReturnValue(client)
    mockLoadPool.mockResolvedValue({ invoices: [invoice, named] })

    await handleCustomerInvoiceRetroMatch(event(invoice))

    expect(updates).toHaveLength(0)
  })

  it('does not suggest an invoice the pool leaves out (paid, credited or not payable)', async () => {
    const invoice = selfBilled()
    const { client, updates } = makeClient({
      invoices: [{ data: invoice, error: null }],
      transactions: [{ count: 0, error: null }, { count: 0, error: null }],
      open_bank_rows: [{ data: [payment()], error: null }],
    })
    mockServiceClient.mockReturnValue(client)
    mockLoadPool.mockResolvedValue({ invoices: [] })

    await handleCustomerInvoiceRetroMatch(event(invoice))

    expect(updates).toHaveLength(0)
  })

  it('does not read the open invoices when no row could pay this one', async () => {
    const invoice = selfBilled()
    const { client, updates } = makeClient({
      invoices: [{ data: invoice, error: null }],
      transactions: [{ count: 0, error: null }, { count: 0, error: null }],
      open_bank_rows: [{ data: [payment({ amount: 410, description: 'SWISH FRAN ANNAN' })], error: null }],
    })
    mockServiceClient.mockReturnValue(client)

    await handleCustomerInvoiceRetroMatch(event(invoice))

    expect(mockLoadPool).not.toHaveBeenCalled()
    expect(updates).toHaveLength(0)
  })

  it('picks the payment closest to the invoice date when two fit equally', async () => {
    const invoice = selfBilled()
    const { client, updates } = makeClient({
      invoices: [{ data: invoice, error: null }],
      transactions: [{ count: 0, error: null }, { count: 0, error: null }, { data: [{ id: 'tx-near' }], error: null }],
      open_bank_rows: [
        {
          data: [payment({ id: 'tx-near', date: '2026-12-05' }), payment({ id: 'tx-far', date: '2026-10-01' })],
          error: null,
        },
      ],
    })
    mockServiceClient.mockReturnValue(client)
    mockLoadPool.mockResolvedValue({ invoices: [invoice] })

    await handleCustomerInvoiceRetroMatch(event(invoice))

    expect(updates[0].filters).toContainEqual(['eq', 'id', 'tx-near'])
  })

  it('never throws at the door that issued the invoice', async () => {
    const { client, updates } = makeClient({
      invoices: [{ data: null, error: { message: 'boom' } }],
    })
    mockServiceClient.mockReturnValue(client)

    await expect(handleCustomerInvoiceRetroMatch(event(selfBilled()))).resolves.toBeUndefined()
    expect(updates).toHaveLength(0)
  })
})
