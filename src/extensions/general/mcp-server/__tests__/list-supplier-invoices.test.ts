import { describe, expect, it, vi, beforeEach } from 'vitest'
import { createQueuedMockSupabase, createRowsMockSupabase } from '@/tests/helpers'
import { tools } from '../server'
import { readAttestHold } from '@/lib/supplier-invoices/attest-hold'

// What the attest policy holds back from payment: nothing unless a test says so.
// readAttestHoldOrUnread is the real one's shape: the strict read, null for every invoice when it fails.
vi.mock('@/lib/supplier-invoices/attest-hold', () => {
  const readAttestHold = vi.fn(async (..._args: unknown[]): Promise<(invoice: unknown) => boolean> => () => false)
  return {
    readAttestHold,
    readAttestHoldOrUnread: async (...args: unknown[]) => {
      try {
        return await readAttestHold(...args)
      } catch {
        return () => null
      }
    },
  }
})

beforeEach(() => {
  vi.mocked(readAttestHold).mockClear()
  vi.mocked(readAttestHold).mockImplementation(async () => () => false)
})

const tool = () => tools.find((candidate) => candidate.name === 'gnubok_list_supplier_invoices')!

const COMPANY = 'company-1'
const USER = 'user-1'
const SUPPLIER_UUID = '11111111-2222-4333-8444-555555555555'

const invoiceRow = (overrides: Record<string, unknown> = {}) => ({
  id: 'si-1',
  supplier_invoice_number: 'F-1001',
  invoice_date: '2026-03-10',
  due_date: '2026-04-09',
  status: 'approved',
  total: 1250,
  total_sek: 1250,
  currency: 'SEK',
  vat_treatment: 'standard',
  remaining_amount: 1250,
  default_dimensions: null,
  supplier: { id: SUPPLIER_UUID, name: 'Office Depot AB' },
  ...overrides,
})

type ListResult = {
  invoices: Array<Record<string, unknown>>
  count: number
  total_count: number
  has_more: boolean
}

describe('gnubok_list_supplier_invoices: filters', () => {
  it('filters by supplier_id alone (eq on supplier_id, no supplier lookup)', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: [invoiceRow()], count: 1 })

    const result = (await tool().execute(
      { supplier_id: SUPPLIER_UUID },
      COMPANY,
      USER,
      supabase as never,
    )) as ListResult

    expect(result.count).toBe(1)
    expect(result.total_count).toBe(1)
    expect(result.has_more).toBe(false)
    expect(result.invoices[0].id).toBe('si-1')
    const eqCalls = findCalls('supplier_invoices', 'eq')
    expect(eqCalls).toContainEqual(['supplier_id', SUPPLIER_UUID])
    // Resolving supplier_name is the only reason to touch suppliers.
    expect(findCalls('suppliers', 'select')).toHaveLength(0)
    expect(findCalls('supplier_invoices', 'gte')).toHaveLength(0)
    expect(findCalls('supplier_invoices', 'lte')).toHaveLength(0)
  })

  it('rejects a non-uuid supplier_id with a pointer to supplier_name', async () => {
    const { supabase } = createQueuedMockSupabase()
    await expect(
      tool().execute({ supplier_id: 'Office Depot' }, COMPANY, USER, supabase as never),
    ).rejects.toThrow(/supplier UUID.*supplier_name/)
  })

  it('rejects non-string filter values instead of silently returning the unfiltered list', async () => {
    const { supabase } = createQueuedMockSupabase()
    await expect(
      tool().execute({ date_from: 20260101 }, COMPANY, USER, supabase as never),
    ).rejects.toThrow(/date_from must be a string/)
    await expect(
      tool().execute({ supplier_name: ['Office Depot'] }, COMPANY, USER, supabase as never),
    ).rejects.toThrow(/supplier_name must be a string/)
    await expect(
      tool().execute({ supplier_id: 42 }, COMPANY, USER, supabase as never),
    ).rejects.toThrow(/supplier_id must be a string/)
    await expect(
      tool().execute({ date_to: null }, COMPANY, USER, supabase as never),
    ).rejects.toThrow(/date_to must be a string/)
  })

  it('rejects a blank supplier_name instead of dropping the filter', async () => {
    const { supabase } = createQueuedMockSupabase()
    await expect(
      tool().execute({ supplier_name: '   ' }, COMPANY, USER, supabase as never),
    ).rejects.toThrow(/supplier_name must not be blank/)
  })

  it('filters by supplier_name alone: literal case-insensitive substring resolved to supplier ids', async () => {
    const { supabase, enqueue, findCall, findCalls } = createQueuedMockSupabase()
    enqueue({
      data: [
        { id: 'sup-1', name: 'Office Depot AB' },
        { id: 'sup-2', name: 'Nordic OFFICE Supplies' },
        { id: 'sup-3', name: 'Byggmax AB' },
      ],
    }) // suppliers fetch
    enqueue({ data: [invoiceRow()], count: 1 }) // invoice list

    const result = (await tool().execute(
      { supplier_name: 'office' },
      COMPANY,
      USER,
      supabase as never,
    )) as ListResult

    expect(result.count).toBe(1)
    expect(findCall('suppliers', 'select')).toEqual(['id, name'])
    expect(findCalls('suppliers', 'eq')).toContainEqual(['company_id', COMPANY])
    expect(findCalls('supplier_invoices', 'in')).toContainEqual([
      'supplier_id',
      ['sup-1', 'sup-2'],
    ])
  })

  it('matches supplier_name literally: * and % are not wildcards', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({
      data: [
        { id: 'sup-1', name: 'Star*Mart' },
        { id: 'sup-2', name: 'Stark & Son AB' },
        { id: 'sup-3', name: '100%_AB' },
      ],
    })
    enqueue({ data: [], count: 0 })

    await tool().execute({ supplier_name: 'Star*Mart' }, COMPANY, USER, supabase as never)

    expect(findCalls('supplier_invoices', 'in')).toContainEqual(['supplier_id', ['sup-1']])
  })

  it('unknown supplier_name yields an empty result without querying invoices', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: [{ id: 'sup-1', name: 'Byggmax AB' }] }) // no substring match

    const result = (await tool().execute(
      { supplier_name: 'no such vendor' },
      COMPANY,
      USER,
      supabase as never,
    )) as ListResult

    expect(result).toEqual({ invoices: [], count: 0, total_count: 0, has_more: false })
    expect(findCalls('supplier_invoices', 'select')).toHaveLength(0)
  })

  it('rejects a supplier_name matching more suppliers than the cap', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({
      data: Array.from({ length: 201 }, (_, i) => ({ id: `sup-${i}`, name: `Byrå AB ${i}` })),
    })

    await expect(
      tool().execute({ supplier_name: 'byrå' }, COMPANY, USER, supabase as never),
    ).rejects.toThrow(/matches more than 200 suppliers/)
  })

  it('filters by date_from alone (gte on invoice_date)', async () => {
    const { supabase, enqueue, findCall, findCalls } = createQueuedMockSupabase()
    enqueue({ data: [], count: 0 })

    await tool().execute({ date_from: '2026-01-01' }, COMPANY, USER, supabase as never)

    expect(findCall('supplier_invoices', 'gte')).toEqual(['invoice_date', '2026-01-01'])
    expect(findCalls('supplier_invoices', 'lte')).toHaveLength(0)
  })

  it('filters by date_to alone (lte on invoice_date)', async () => {
    const { supabase, enqueue, findCall, findCalls } = createQueuedMockSupabase()
    enqueue({ data: [], count: 0 })

    await tool().execute({ date_to: '2026-06-30' }, COMPANY, USER, supabase as never)

    expect(findCall('supplier_invoices', 'lte')).toEqual(['invoice_date', '2026-06-30'])
    expect(findCalls('supplier_invoices', 'gte')).toHaveLength(0)
  })

  it('combines status, supplier_id, supplier_name and date range', async () => {
    const { supabase, enqueue, findCall, findCalls } = createQueuedMockSupabase()
    enqueue({ data: [{ id: SUPPLIER_UUID, name: 'Office Depot AB' }] }) // suppliers fetch
    enqueue({ data: [invoiceRow()], count: 1 }) // the to_pay candidates

    const result = (await tool().execute(
      {
        status: 'to_pay',
        supplier_id: SUPPLIER_UUID,
        supplier_name: 'office',
        date_from: '2026-01-01',
        date_to: '2026-12-31',
      },
      COMPANY,
      USER,
      supabase as never,
    )) as ListResult

    expect(result.count).toBe(1)
    const inCalls = findCalls('supplier_invoices', 'in')
    expect(inCalls).toContainEqual(['status', ['registered', 'approved', 'partially_paid', 'overdue']])
    expect(inCalls).toContainEqual(['supplier_id', [SUPPLIER_UUID]])
    expect(findCalls('supplier_invoices', 'eq')).toContainEqual(['supplier_id', SUPPLIER_UUID])
    expect(findCall('supplier_invoices', 'gte')).toEqual(['invoice_date', '2026-01-01'])
    expect(findCall('supplier_invoices', 'lte')).toEqual(['invoice_date', '2026-12-31'])
    // Deterministic order: due_date with the unique id as tiebreaker.
    const orderCalls = findCalls('supplier_invoices', 'order')
    expect(orderCalls).toContainEqual(['due_date', { ascending: true }])
    expect(orderCalls).toContainEqual(['id', { ascending: true }])
  })

  // to_pay is the Att betala tab (lib/supplier-invoices/to-pay.ts): an
  // unattested invoice is to pay unless the attest policy holds it, and what
  // the bank has or has nothing left is not. total_count counts what to_pay
  // means, not the statuses read.
  it('to_pay is the Att betala tab: unattested included, what the policy holds or nothing is left on left out', async () => {
    vi.mocked(readAttestHold).mockImplementation(async () => (invoice) => (invoice as { id?: string }).id === 'si-held')
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({
      data: [
        invoiceRow({ id: 'si-unattested', status: 'registered', approved_at: null }),
        invoiceRow({ id: 'si-held', status: 'registered', approved_at: null }),
        invoiceRow({ id: 'si-nothing-left', status: 'partially_paid', remaining_amount: 0 }),
        invoiceRow({ id: 'si-credit', status: 'approved', is_credit_note: true }),
        invoiceRow({ id: 'si-approved', status: 'approved', approved_at: '2026-04-01T08:00:00Z' }),
      ],
      count: 5,
    })

    const result = (await tool().execute({ status: 'to_pay', limit: 1 }, COMPANY, USER, supabase as never)) as ListResult

    expect(result.invoices.map((invoice) => invoice.id)).toEqual(['si-unattested'])
    expect(result.total_count).toBe(2)
    expect(result.has_more).toBe(true)
    expect(findCalls('supplier_invoices', 'in')).toContainEqual(['status', ['registered', 'approved', 'partially_paid', 'overdue']])
    // One the supplier debits itself has nothing to pay (crm#1463).
    expect(findCalls('supplier_invoices', 'eq')).toContainEqual(['auto_debit', false])
  })

  // For #207: an attested invoice the nightly flip stored as overdue is
  // still attested, and a part-paid invoice past its due date is overdue.
  it('status=approved reads the attest mark and returns an attested invoice stored as overdue', async () => {
    const { supabase, enqueue, findCall, findCalls } = createQueuedMockSupabase()
    enqueue({ data: [invoiceRow({ status: 'overdue', approved_at: '2026-03-20T09:00:00Z' })], count: 1 })
    const result = (await tool().execute({ status: 'approved' }, COMPANY, USER, supabase as never)) as ListResult
    expect(result.invoices[0]).toMatchObject({ status: 'overdue', approved_at: '2026-03-20T09:00:00Z' })
    expect(findCalls('supplier_invoices', 'in')).toContainEqual(['status', ['registered', 'approved', 'overdue']])
    expect(findCall('supplier_invoices', 'or')).toEqual(['status.eq.approved,approved_at.not.is.null'])
    expect(findCalls('supplier_invoices', 'eq')).not.toContainEqual(['status', 'approved'])
    expect(findCalls('company_settings', 'select')).toHaveLength(0)
  })

  it('status=overdue is computed, so a part-paid invoice past its due date is returned', async () => {
    const { supabase, enqueue, findCall, findCalls } = createQueuedMockSupabase()
    enqueue({ data: [invoiceRow({ status: 'partially_paid', remaining_amount: 850 })], count: 1 })
    const result = (await tool().execute({ status: 'overdue' }, COMPANY, USER, supabase as never)) as ListResult
    expect(result.invoices[0]).toMatchObject({ status: 'partially_paid', remaining_amount: 850 })
    expect(findCalls('supplier_invoices', 'in')).toContainEqual(['status', ['registered', 'approved', 'partially_paid', 'overdue']])
    expect(findCalls('supplier_invoices', 'eq')).toContainEqual(['is_credit_note', false])
    expect(findCall('supplier_invoices', 'gt')).toEqual(['remaining_amount', 0.005])
    expect(findCall('supplier_invoices', 'lt')).toEqual(['due_date', expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/)])
    expect(findCalls('supplier_invoices', 'eq')).not.toContainEqual(['status', 'overdue'])
  })

  it('fails a to_pay call when the attest policy cannot be read: "not held" would call a held invoice payable', async () => {
    // A PostgREST error object, as the policy read throws it: the tool wraps it.
    vi.mocked(readAttestHold).mockRejectedValue({ message: 'statement timeout', code: '57014' })
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [invoiceRow({ id: 'si-held', status: 'registered', approved_at: null })] })

    await expect(tool().execute({ status: 'to_pay' }, COMPANY, USER, supabase as never)).rejects.toMatchObject({
      message: expect.stringMatching(/^Database error: statement timeout/),
      code: '57014',
    })
    expect(readAttestHold).toHaveBeenCalledWith(supabase, COMPANY, { strict: true })
  })

  it('reads the rate for the attest policy, never the registrant, and returns neither', async () => {
    const toPayMock = createQueuedMockSupabase()
    toPayMock.enqueue({ data: [invoiceRow({ status: 'registered', approved_at: null, user_id: 'registrant-1', exchange_rate: null })] })
    const toPay = (await tool().execute({ status: 'to_pay' }, COMPANY, USER, toPayMock.supabase as never)) as ListResult
    const [toPayColumns, toPayOptions] = toPayMock.findCall('supplier_invoices', 'select') as [string, unknown]
    expect(toPayColumns).not.toMatch(/\buser_id\b/)
    expect(toPayColumns).toMatch(/\bexchange_rate\b/)
    // to_pay counts what it keeps, not what the database matched.
    expect(toPayOptions).toBeUndefined()
    expect(toPay.invoices[0]).not.toHaveProperty('user_id')
    expect(toPay.invoices[0]).not.toHaveProperty('exchange_rate')

    const approvedMock = createQueuedMockSupabase()
    approvedMock.enqueue({ data: [invoiceRow()], count: 1 })
    await tool().execute({ status: 'approved' }, COMPANY, USER, approvedMock.supabase as never)
    const [columns, options] = approvedMock.findCall('supplier_invoices', 'select') as [string, unknown]
    expect(columns).not.toMatch(/\buser_id\b/)
    expect(options).toEqual({ count: 'exact' })
  })

  it('reads the attest policy once for a list with something owed, and never for a settled one', async () => {
    const settled = createQueuedMockSupabase()
    settled.enqueue({ data: [invoiceRow({ status: 'paid', remaining_amount: 0 })], count: 1 })
    await tool().execute({ status: 'paid' }, COMPANY, USER, settled.supabase as never)
    expect(readAttestHold).not.toHaveBeenCalled()

    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: [invoiceRow({ status: 'registered' })], count: 1 })
    await tool().execute({ status: 'registered' }, COMPANY, USER, supabase as never)
    expect(readAttestHold).toHaveBeenCalledTimes(1)

    vi.mocked(readAttestHold).mockClear()
    const toPay = createQueuedMockSupabase()
    toPay.enqueue({ data: [invoiceRow({ status: 'registered' })] })
    await tool().execute({ status: 'to_pay' }, COMPANY, USER, toPay.supabase as never)
    expect(readAttestHold).toHaveBeenCalledTimes(1)
    expect(findCalls('supplier_invoices', 'eq')).toContainEqual(['status', 'registered'])
  })

  it('rejects a malformed date', async () => {
    const { supabase } = createQueuedMockSupabase()
    await expect(
      tool().execute({ date_from: '01/02/2026' }, COMPANY, USER, supabase as never),
    ).rejects.toThrow(/date_from must be a valid ISO date/)
    await expect(
      tool().execute({ date_to: '2026-6-1' }, COMPANY, USER, supabase as never),
    ).rejects.toThrow(/date_to must be a valid ISO date/)
  })

  it('rejects an impossible calendar date that passes the shape regex', async () => {
    const { supabase } = createQueuedMockSupabase()
    await expect(
      tool().execute({ date_from: '2026-02-30' }, COMPANY, USER, supabase as never),
    ).rejects.toThrow(/date_from must be a valid ISO date/)
    await expect(
      tool().execute({ date_to: '2026-13-01' }, COMPANY, USER, supabase as never),
    ).rejects.toThrow(/date_to must be a valid ISO date/)
  })

  it('rejects a reversed date range', async () => {
    const { supabase } = createQueuedMockSupabase()
    await expect(
      tool().execute(
        { date_from: '2026-12-31', date_to: '2026-01-01' },
        COMPANY,
        USER,
        supabase as never,
      ),
    ).rejects.toThrow(/date_from must not be after date_to/)
  })

  it('signals truncation: total_count and has_more expose rows past the limit', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({
      data: Array.from({ length: 50 }, (_, i) => invoiceRow({ id: `si-${i}` })),
      count: 60,
    })

    const result = (await tool().execute(
      { date_from: '2026-01-01', date_to: '2026-03-31' },
      COMPANY,
      USER,
      supabase as never,
    )) as ListResult

    expect(result.count).toBe(50)
    expect(result.total_count).toBe(60)
    expect(result.has_more).toBe(true)
  })

  it('keeps the unfiltered path unchanged: no supplier lookup, no date filters', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: [invoiceRow(), invoiceRow({ id: 'si-2' })], count: 2 })

    const result = (await tool().execute({}, COMPANY, USER, supabase as never)) as ListResult

    expect(result.count).toBe(2)
    expect(result.total_count).toBe(2)
    expect(result.has_more).toBe(false)
    expect(findCalls('suppliers', 'select')).toHaveLength(0)
    expect(findCalls('supplier_invoices', 'gte')).toHaveLength(0)
    expect(findCalls('supplier_invoices', 'lte')).toHaveLength(0)
    expect(findCalls('supplier_invoices', 'in')).toHaveLength(0)
  })
})

// crm#1229: "attested, paid by hand at the bank, money not landed" and
// "attested, nothing paid" looked identical in this listing, and so did an
// attested overdue invoice and an unattested one.
describe('gnubok_list_supplier_invoices: attest and "I banken" marks', () => {
  it('projects approved_at and bank_entered_at and returns them on each invoice', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({
      data: [
        invoiceRow({ status: 'overdue', approved_at: '2026-04-01T08:00:00Z', bank_entered_at: '2026-04-08T09:00:00Z' }),
        invoiceRow({ id: 'si-2', status: 'overdue', approved_at: null, bank_entered_at: null }),
      ],
      count: 2,
    })

    const result = (await tool().execute({ status: 'to_pay' }, COMPANY, USER, supabase as never)) as ListResult

    const [columns] = findCall('supplier_invoices', 'select') as [string]
    expect(columns).toMatch(/\bapproved_at\b/)
    expect(columns).toMatch(/\bbank_entered_at\b/)
    expect(result.invoices[0]).toMatchObject({ approved_at: '2026-04-01T08:00:00Z', bank_entered_at: '2026-04-08T09:00:00Z' })
    expect(result.invoices[1]).toMatchObject({ approved_at: null, bank_entered_at: null })
  })
})

describe('gnubok_list_supplier_invoices: notes', () => {
  it('projects the free note and returns it on each invoice, null when there is none', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({
      data: [invoiceRow({ notes: 'Betalningspåminnelse, inte en ny faktura' }), invoiceRow({ id: 'si-2', notes: null })],
      count: 2,
    })

    const result = (await tool().execute({}, COMPANY, USER, supabase as never)) as ListResult

    const [columns] = findCall('supplier_invoices', 'select') as [string]
    expect(columns).toMatch(/\bnotes\b/)
    expect(result.invoices[0]).toMatchObject({ notes: 'Betalningspåminnelse, inte en ny faktura' })
    expect(result.invoices[1]).toMatchObject({ notes: null })
  })
})

describe('gnubok_list_supplier_invoices: a VAT registration in another country', () => {
  it('says which registration an invoice is reported under and what kind of purchase it is', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    const abroad = { vat_treatment: 'foreign_registration', vat_registration_id: 'reg-nl', registration_purchase: 'local_vat' }
    enqueue({
      data: [invoiceRow(abroad), invoiceRow({ id: 'si-2', vat_registration_id: null, registration_purchase: null })],
      count: 2,
    })

    const result = (await tool().execute({}, COMPANY, USER, supabase as never)) as ListResult

    const [columns] = findCall('supplier_invoices', 'select') as [string]
    expect(columns).toMatch(/\bvat_registration_id, registration_purchase\b/)
    expect(result.invoices[0]).toMatchObject(abroad)
    expect(result.invoices[1]).toMatchObject({ vat_registration_id: null, registration_purchase: null })
  })
})

// crm#1282: the app showed two invoices as "I betalning" (an open bank
// payment order, unsigned at the bank) while this listing said approved with
// the full remaining_amount, so the agent could not tell what had happened.
describe('gnubok_list_supplier_invoices: open_payment, read as the app reads it', () => {
  it('carries the open bank payment order of an unsettled invoice, with the bank status and failure code', async () => {
    const { supabase, enqueue, findCall, findCalls } = createQueuedMockSupabase()
    enqueue({
      data: [
        invoiceRow({ id: 'si-in-bank', status: 'approved' }),
        invoiceRow({ id: 'si-free', status: 'approved' }),
        invoiceRow({ id: 'si-paid', status: 'paid', remaining_amount: 0 }),
      ],
      count: 3,
    })
    enqueue({ data: [] }) // supplier_payment_batch_items: no payment file
    enqueue({
      data: [
        {
          id: 'order-1',
          supplier_invoice_id: 'si-in-bank',
          status: 'submitted',
          created_at: '2026-10-01T08:52:46Z',
          supplier_invoice_payment_id: null,
          provider_status: 'RCVD',
          provider_error_code: null,
        },
      ],
    })

    const result = (await tool().execute({}, COMPANY, USER, supabase as never)) as ListResult

    const byId = new Map(result.invoices.map((invoice) => [invoice.id, invoice]))
    expect(byId.get('si-in-bank')).toMatchObject({
      status: 'approved',
      open_payment: {
        batch: null,
        payment_order: { id: 'order-1', status: 'submitted', created_at: '2026-10-01T08:52:46Z', provider_status: 'RCVD', provider_error_code: null },
      },
    })
    expect(byId.get('si-free')).toMatchObject({ open_payment: null })
    expect(byId.get('si-paid')).toMatchObject({ open_payment: null })
    // Only the unsettled invoices are asked about, inside the company, among the open statuses.
    expect(findCall('payment_orders', 'in')).toEqual(['supplier_invoice_id', ['si-in-bank', 'si-free']])
    expect(findCalls('payment_orders', 'eq')).toContainEqual(['company_id', COMPANY])
    expect(findCalls('payment_orders', 'in')).toContainEqual(['status', expect.arrayContaining(['submitted', 'awaiting_signature', 'executed'])])
  })

  it('carries the payment file an invoice sits in, and leaves a failed order out', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [invoiceRow({ id: 'si-file' }), invoiceRow({ id: 'si-failed' })], count: 2 })
    enqueue({ data: [{ supplier_invoice_id: 'si-file', batch: { id: 'file-1', status: 'created', created_at: '2026-10-02T08:00:00Z' } }] })
    // The read asks for open statuses only; a row the database still returned in a final status counts for nothing.
    enqueue({ data: [{ id: 'order-2', supplier_invoice_id: 'si-failed', status: 'failed', created_at: '2026-10-02T09:00:00Z', supplier_invoice_payment_id: null, provider_status: null, provider_error_code: 'EXECUTION_DATE_INVALID' }] })

    const result = (await tool().execute({}, COMPANY, USER, supabase as never)) as ListResult

    expect(result.invoices[0]).toMatchObject({ id: 'si-file', open_payment: { batch: { id: 'file-1', created_at: '2026-10-02T08:00:00Z' }, payment_order: null } })
    expect(result.invoices[1]).toMatchObject({ id: 'si-failed', open_payment: null })
  })

  it('fails the call when the payment instructions cannot be read: a null would say nothing pays the invoice', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [invoiceRow()], count: 1 })
    enqueue({ data: [] })
    enqueue({ data: null, error: { message: 'DB error', code: '57014' } })

    await expect(tool().execute({}, COMPANY, USER, supabase as never)).rejects.toThrow(/DB error/)
  })
})

describe('gnubok_list_supplier_invoices: payment_state, in the words the app shows', () => {
  it('says whether each invoice is paid, on what day, and what waits for the attest', async () => {
    vi.mocked(readAttestHold).mockImplementation(async () => (invoice) => (invoice as { id?: string }).id === 'si-attest')
    const { supabase } = createRowsMockSupabase({
      supplier_invoices: [
        { ...invoiceRow({ id: 'si-attest', status: 'registered', due_date: '2099-01-20' }), company_id: COMPANY },
        { ...invoiceRow({ id: 'si-to-pay', status: 'approved', due_date: '2099-01-21' }), company_id: COMPANY },
        { ...invoiceRow({ id: 'si-bank', status: 'approved', due_date: '2099-01-22' }), company_id: COMPANY },
        { ...invoiceRow({ id: 'si-paid', status: 'paid', due_date: '2099-01-23', remaining_amount: 0, paid_at: '2098-12-14T12:00:00Z' }), company_id: COMPANY },
      ],
      payment_orders: [
        { id: 'order-1', company_id: COMPANY, supplier_invoice_id: 'si-bank', status: 'accepted', created_at: '2098-12-12T08:00:00Z', requested_execution_date: '2099-01-22', supplier_invoice_payment_id: null },
      ],
      supplier_invoice_payments: [
        { id: 'p1', company_id: COMPANY, supplier_invoice_id: 'si-paid', payment_date: '2098-12-14', transaction_id: 'row-1', journal_entry_id: null },
      ],
      transactions: [{ id: 'row-1', company_id: COMPANY, cash_account_id: 'account-1' }],
      cash_accounts: [{ id: 'account-1', company_id: COMPANY, name: 'Företagskontot', ledger_account: '1930', enabled: true }],
    })

    const result = (await tool().execute({}, COMPANY, USER, supabase as never)) as ListResult

    expect(Object.fromEntries(result.invoices.map((invoice) => [invoice.id, invoice.payment_state]))).toEqual({
      'si-attest': { state: 'to_attest', date: null, text: 'Att attestera' },
      'si-to-pay': { state: 'to_pay', date: null, text: 'Att betala' },
      'si-bank': { state: 'scheduled', date: '2099-01-22', text: 'Betalas 22 jan 2099' },
      'si-paid': { state: 'paid', date: '2098-12-14', text: 'Betald 14 dec 2098' },
    })
    // Read for the state alone.
    expect(result.invoices[3]).not.toHaveProperty('paid_at')
    expect(result.invoices[3]).not.toHaveProperty('payment_journal_entry_id')
  })

  it('says the chip words: a part-paid invoice past its due date is Förfallen with its date, the tick beside it', async () => {
    const { supabase } = createRowsMockSupabase({
      supplier_invoices: [
        { ...invoiceRow({ id: 'si-part', status: 'partially_paid', due_date: '2020-03-10', remaining_amount: 1200 }), company_id: COMPANY },
        { ...invoiceRow({ id: 'si-ticked', status: 'overdue', due_date: '2020-03-03', bank_entered_at: '2020-03-01T08:00:00Z' }), company_id: COMPANY },
      ],
    })

    const result = (await tool().execute({}, COMPANY, USER, supabase as never)) as ListResult

    expect(Object.fromEntries(result.invoices.map((invoice) => [invoice.id, invoice.payment_state]))).toEqual({
      'si-part': { state: 'partially_paid', date: null, text: 'Förfallen 10 mars 2020' },
      'si-ticked': { state: 'overdue', date: '2020-03-03', text: 'Förfallen 3 mars 2020 · I banken' },
    })
  })

  it('says an invoice a payment provider holds is there, never Att betala, past its due date too', async () => {
    const { supabase } = createRowsMockSupabase({
      supplier_invoices: [
        { ...invoiceRow({ id: 'si-provider', status: 'overdue', due_date: '2020-03-10', bank_entered_at: '2020-03-01T08:00:00Z' }), company_id: COMPANY },
      ],
      supplier_invoice_provider_handoffs: [
        { id: 'h-1', company_id: COMPANY, supplier_invoice_id: 'si-provider', connection_id: 'c-1', provider_name: 'Exempelbetal', status: 'sent', refusal: null, created_at: '2020-03-02T08:00:00Z' },
      ],
    })

    const result = (await tool().execute({}, COMPANY, USER, supabase as never)) as ListResult

    expect(result.invoices[0].payment_state).toEqual({ state: 'at_payment_provider', date: null, text: 'Hos betaltjänst' })
  })

  it('tells no state where the attest policy could not be read: the stored status, never Att betala', async () => {
    vi.mocked(readAttestHold).mockRejectedValue(new Error('statement timeout'))
    const { supabase } = createRowsMockSupabase({
      supplier_invoices: [
        { ...invoiceRow({ id: 'si-open', status: 'registered', approved_at: null, due_date: '2099-01-20' }), company_id: COMPANY },
        { ...invoiceRow({ id: 'si-paid', status: 'paid', remaining_amount: 0, paid_at: '2098-12-14T12:00:00Z' }), company_id: COMPANY },
      ],
    })

    const result = (await tool().execute({}, COMPANY, USER, supabase as never)) as ListResult

    expect(Object.fromEntries(result.invoices.map((invoice) => [invoice.id, invoice.payment_state]))).toEqual({
      'si-open': { state: null, date: null, text: 'Registrerad' },
      'si-paid': { state: 'paid', date: '2098-12-14', text: 'Betald 14 dec 2098' },
    })
  })

  it('says an unpaid invoice looks paid when an open bank row is proposed as its payment, with the row and how sure', async () => {
    // 999-0003 is a valid bankgiro (the giro reading checks it).
    const supplier = { id: SUPPLIER_UUID, name: 'Office Depot AB', bankgiro: '999-0003', plusgiro: null }
    const { supabase } = createRowsMockSupabase({
      supplier_invoices: [
        { ...invoiceRow({ id: 'si-late', status: 'overdue', invoice_date: '2020-01-01', due_date: '2020-01-31', supplier }), company_id: COMPANY },
        { ...invoiceRow({ id: 'si-soon', status: 'approved', invoice_date: '2098-12-01', due_date: '2099-01-31', supplier }), company_id: COMPANY },
      ],
      open_bank_rows: [
        { id: 'row-1', company_id: COMPANY, date: '2020-02-20', amount: -1250, currency: 'SEK', counterparty_account: '999-0003', potential_supplier_invoice_id: 'si-late' },
        { id: 'row-2', company_id: COMPANY, date: '2098-12-20', amount: -1250, currency: 'SEK', counterparty_account: '999-0003', potential_supplier_invoice_id: 'si-soon' },
      ],
    })

    const result = (await tool().execute({}, COMPANY, USER, supabase as never)) as ListResult

    expect(Object.fromEntries(result.invoices.map((invoice) => [invoice.id, invoice.payment_state]))).toEqual({
      'si-late': { state: 'looks_paid', date: '2020-02-20', text: 'Ser betald ut? 20 feb 2020 · Stark', bank_row: { transaction_id: 'row-1', evidence_level: 'stark' } },
      // Before its due date too: a payment already gone is never one to pay.
      'si-soon': { state: 'looks_paid', date: '2098-12-20', text: 'Ser betald ut? 20 dec 2098 · Stark', bank_row: { transaction_id: 'row-2', evidence_level: 'stark' } },
    })
  })

  it('says an unpaid invoice looks booked when one posted verifikat already books its payment against leverantörsskulder', async () => {
    const { supabase } = createRowsMockSupabase({
      supplier_invoices: [{ ...invoiceRow({ id: 'si-booked', status: 'overdue', invoice_date: '2020-01-01', due_date: '2020-01-31', is_credit_note: false }), company_id: COMPANY }],
      transactions: [{ id: 'row-9', company_id: COMPANY, date: '2020-02-10', amount: -1250, journal_entry_id: 'je-9' }],
      journal_entries: [{ id: 'je-9', company_id: COMPANY, status: 'posted', voucher_series: 'A', voucher_number: 123 }],
      journal_entry_lines: [
        { id: 'l1', journal_entry_id: 'je-9', account_number: '2440', debit_amount: 1250, credit_amount: 0 },
        { id: 'l2', journal_entry_id: 'je-9', account_number: '1930', debit_amount: 0, credit_amount: 1250 },
      ],
      supplier_invoice_payments: [],
    })

    const result = (await tool().execute({}, COMPANY, USER, supabase as never)) as ListResult

    expect(result.invoices[0].payment_state).toEqual({
      state: 'looks_booked',
      date: '2020-02-10',
      text: 'Betald enligt A123?',
      verifikat: { journal_entry_id: 'je-9', voucher: 'A123' },
    })
  })

  it('says no looks-paid guess for an invoice a payment provider holds, or whose attest could not be read', async () => {
    const supplier = { id: SUPPLIER_UUID, name: 'Office Depot AB', bankgiro: '999-0003', plusgiro: null }
    const rows = {
      supplier_invoices: [
        { ...invoiceRow({ id: 'si-provider', status: 'overdue', invoice_date: '2020-01-01', due_date: '2020-01-31', supplier }), company_id: COMPANY },
      ],
      open_bank_rows: [
        { id: 'row-1', company_id: COMPANY, date: '2020-02-20', amount: -1250, currency: 'SEK', counterparty_account: '999-0003', potential_supplier_invoice_id: 'si-provider' },
      ],
    }
    const held = createRowsMockSupabase({
      ...rows,
      supplier_invoice_provider_handoffs: [
        { id: 'h-1', company_id: COMPANY, supplier_invoice_id: 'si-provider', connection_id: 'c-1', provider_name: 'Exempelbetal', status: 'sent', refusal: null, created_at: '2020-01-20T08:00:00Z' },
      ],
    })
    const atProvider = (await tool().execute({}, COMPANY, USER, held.supabase as never)) as ListResult
    expect(atProvider.invoices[0].payment_state).toEqual({ state: 'at_payment_provider', date: null, text: 'Hos betaltjänst' })

    vi.mocked(readAttestHold).mockRejectedValue(new Error('statement timeout'))
    const unread = createRowsMockSupabase(rows)
    const result = (await tool().execute({}, COMPANY, USER, unread.supabase as never)) as ListResult
    expect(result.invoices[0].payment_state).toMatchObject({ state: null })
  })
})
