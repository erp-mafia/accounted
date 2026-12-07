/**
 * linkCreditNoteToInvoice (crm#1852): an existing credit note linked to the
 * existing invoice it credits. The kundreskontra side of an ordinary credit
 * and nothing else: every pair an ordinary credit would have booked, and
 * every pair that is not one credit of one invoice, is refused before a
 * write. Under kontantmetoden a paid original whose refund verifikat already
 * booked the credit is linked to that verifikat instead, with nothing booked.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { eventBus } from '@/lib/events'
import { createLogger } from '@/lib/logger'

const mocks = vi.hoisted(() => ({
  lines: [] as Array<Record<string, unknown>>,
  lineAccounts: [] as string[],
  recordInvoicePaymentRow: vi.fn(),
  removeInvoicePaymentRow: vi.fn(async () => true),
}))
vi.mock('@/lib/bookkeeping/entry-lines', () => ({
  fetchLinesByEntryIds: vi.fn(async () => mocks.lines),
}))
vi.mock('@/lib/invoices/invoice-settlement-side', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/invoices/invoice-settlement-side')>()),
  invoiceLinePostingAccounts: vi.fn(async () => mocks.lineAccounts),
}))
vi.mock('@/lib/invoices/invoice-payment-row', () => ({
  recordInvoicePaymentRow: mocks.recordInvoicePaymentRow,
  removeInvoicePaymentRow: mocks.removeInvoicePaymentRow,
}))

import { linkCreditNoteToInvoice } from '../link-credit-note'

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const INVOICE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const CREDIT_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const CUSTOMER_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'

type Row = Record<string, unknown>

const ORIGINAL: Row = {
  id: INVOICE_ID,
  company_id: COMPANY_ID,
  customer_id: CUSTOMER_ID,
  invoice_number: '1042',
  document_type: 'invoice',
  status: 'overdue',
  total: 12500,
  paid_amount: 0,
  remaining_amount: 12500,
  paid_at: null,
  currency: 'SEK',
  exchange_rate: null,
  journal_entry_id: null,
  credited_invoice_id: null,
  deduction_total: 0,
}

const CREDIT_NOTE: Row = {
  ...ORIGINAL,
  id: CREDIT_ID,
  invoice_number: '1043',
  status: 'credited',
  total: -12500,
  remaining_amount: 0,
}

interface World {
  invoices: Row[]
  accountingMethod: string | null
  writeOffs: Row[]
  /** journal_entries, invoice_payments and supplier_invoice_payments rows. */
  entries: Row[]
  payments: Row[]
  supplierPayments: Row[]
  periods: Row[]
  /** webshop_store_settings rows: the accounts the company's stores book payment methods to. */
  stores: Row[]
  /** Applied to the world just before the given update number (1-based) runs. */
  beforeUpdate?: Record<number, (world: World) => void>
  /** The error the first update answers with. */
  linkError?: { message: string; code?: string }
  readError?: { message: string; code?: string }
}

interface Filter { op: 'eq' | 'neq' | 'is' | 'in'; column: string; value: unknown }

/**
 * A small in-memory `invoices` table that applies the filters the service
 * sends, so a compare-and-set that should miss does miss.
 */
function createWorld(overrides: Partial<World> = {}) {
  const world: World = {
    invoices: [{ ...ORIGINAL }, { ...CREDIT_NOTE }],
    accountingMethod: 'cash',
    writeOffs: [],
    entries: [],
    payments: [],
    supplierPayments: [],
    periods: [],
    stores: [],
    ...overrides,
  }
  const updates: Array<{ table: string; values: Row; filters: Filter[] }> = []

  const matches = (row: Row, filters: Filter[]) =>
    filters.every((f) => {
      const cell = row[f.column] ?? null
      if (f.op === 'eq') return cell === f.value
      if (f.op === 'neq') return cell !== f.value
      if (f.op === 'is') return cell === f.value
      return (f.value as unknown[]).includes(cell)
    })

  const from = (table: string) => {
    const filters: Filter[] = []
    let values: Row | null = null
    let single = false
    let head = false
    const resolveQuery = () => {
      if (table === 'company_settings') {
        return { data: world.accountingMethod ? { accounting_method: world.accountingMethod } : null, error: null }
      }
      if (table === 'invoice_write_offs') return { data: world.writeOffs, error: null }
      const tables: Record<string, Row[] | undefined> = {
        journal_entries: world.entries,
        invoice_payments: world.payments,
        supplier_invoice_payments: world.supplierPayments,
        fiscal_periods: world.periods,
        webshop_store_settings: world.stores,
      }
      const plain = tables[table]
      if (plain) {
        const hit = plain.filter((row) => matches(row, filters))
        return { data: single ? (hit[0] ?? null) : hit, error: null }
      }
      if (values) {
        const number = updates.length + 1
        world.beforeUpdate?.[number]?.(world)
        updates.push({ table, values, filters })
        if (number === 1 && world.linkError) return { data: null, error: world.linkError }
        const hit = world.invoices.filter((row) => matches(row, filters))
        for (const row of hit) Object.assign(row, values)
        return { data: single ? (hit[0] ?? null) : hit, error: null }
      }
      if (world.readError) return { data: null, error: world.readError, count: null }
      const hit = world.invoices.filter((row) => matches(row, filters))
      if (head) return { data: null, error: null, count: hit.length }
      return { data: single ? (hit[0] ?? null) : hit, error: null }
    }
    const chain = {
      select: (_columns?: string, options?: { head?: boolean }) => {
        if (options?.head) head = true
        return chain
      },
      update: (next: Row) => {
        values = next
        return chain
      },
      eq: (column: string, value: unknown) => (filters.push({ op: 'eq', column, value }), chain),
      neq: (column: string, value: unknown) => (filters.push({ op: 'neq', column, value }), chain),
      is: (column: string, value: unknown) => (filters.push({ op: 'is', column, value }), chain),
      in: (column: string, value: unknown) => (filters.push({ op: 'in', column, value }), chain),
      limit: () => chain,
      maybeSingle: () => {
        single = true
        return chain
      },
      then: (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
        Promise.resolve(resolveQuery()).then(resolve, reject),
    }
    return chain
  }

  const run = (dryRun = false, journalEntryId: string | null = null) =>
    linkCreditNoteToInvoice({
      supabase: { from } as never,
      companyId: COMPANY_ID,
      userId: 'user-1',
      creditNoteId: CREDIT_ID,
      invoiceId: INVOICE_ID,
      log: createLogger('test'),
      journalEntryId,
      dryRun,
    })
  const row = (id: string) => world.invoices.find((r) => r.id === id)!
  return { world, updates, run, row }
}

/** A world whose original or credit note differs from the linkable pair. */
function withRows(original: Row = {}, creditNote: Row = {}, rest: Partial<World> = {}) {
  return createWorld({ invoices: [{ ...ORIGINAL, ...original }, { ...CREDIT_NOTE, ...creditNote }], ...rest })
}

const created = vi.fn()

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
  eventBus.on('credit_note.created', created)
})

describe('linkCreditNoteToInvoice: the link', () => {
  it('links the credit note, moves the original to credited and books nothing', async () => {
    const { run, row, updates } = createWorld()
    const result = await run()

    expect(result).toMatchObject({ ok: true, dryRun: false, creditAmount: 12500, openAmount: 12500, currency: 'SEK' })
    expect(row(CREDIT_ID)).toMatchObject({ credited_invoice_id: INVOICE_ID, status: 'sent' })
    // Nothing is left to pay on the credited original (crm#1886).
    expect(row(INVOICE_ID)).toMatchObject({ status: 'credited', paid_amount: 0, remaining_amount: 0, journal_entry_id: null })
    // Two writes, both on invoices: no journal table is ever touched.
    expect(updates.map((u) => u.table)).toEqual(['invoices', 'invoices'])
    expect(updates[1].values).toEqual({ status: 'credited', remaining_amount: 0 })
  })

  it('writes the link as a compare-and-set on what was read', async () => {
    const { run, updates } = createWorld()
    await run()
    expect(updates[0].filters).toEqual(
      expect.arrayContaining([
        { op: 'eq', column: 'id', value: CREDIT_ID },
        { op: 'eq', column: 'company_id', value: COMPANY_ID },
        { op: 'is', column: 'credited_invoice_id', value: null },
        { op: 'eq', column: 'status', value: 'credited' },
      ]),
    )
    expect(updates[1].filters).toEqual(
      expect.arrayContaining([
        { op: 'eq', column: 'id', value: INVOICE_ID },
        { op: 'eq', column: 'company_id', value: COMPANY_ID },
      ]),
    )
  })

  it('emits credit_note.created with the linked credit note', async () => {
    const { run } = createWorld()
    await run()
    expect(created).toHaveBeenCalledTimes(1)
    expect(created.mock.calls[0][0]).toMatchObject({
      companyId: COMPANY_ID,
      userId: 'user-1',
      creditNote: { id: CREDIT_ID, credited_invoice_id: INVOICE_ID, status: 'sent' },
    })
  })

  it('links a credit note that already rests at sent, and a sent original', async () => {
    const { run, row } = withRows({ status: 'sent' }, { status: 'sent' })
    expect(await run()).toMatchObject({ ok: true })
    expect(row(INVOICE_ID).status).toBe('credited')
  })

  it('a dry run checks everything and writes nothing', async () => {
    const { run, updates, row } = createWorld()
    const result = await run(true)
    expect(result).toMatchObject({ ok: true, dryRun: true, creditAmount: 12500 })
    expect(updates).toEqual([])
    expect(row(INVOICE_ID).status).toBe('overdue')
    expect(created).not.toHaveBeenCalled()
  })
})

describe('linkCreditNoteToInvoice: refusals, none of which writes', () => {
  async function refused(setup: ReturnType<typeof createWorld>) {
    const result = await setup.run()
    expect(setup.updates).toEqual([])
    expect(created).not.toHaveBeenCalled()
    return result
  }

  it('a credit note or an invoice that does not exist in the company', async () => {
    expect(await refused(createWorld({ invoices: [{ ...ORIGINAL }] }))).toEqual({
      ok: false, code: 'INVOICE_NOT_FOUND', details: { missing: 'credit_note' },
    })
    expect(await refused(createWorld({ invoices: [{ ...CREDIT_NOTE }] }))).toEqual({
      ok: false, code: 'INVOICE_NOT_FOUND', details: { missing: 'invoice' },
    })
    expect(await refused(withRows({ company_id: 'another-company' }))).toMatchObject({ code: 'INVOICE_NOT_FOUND' })
  })

  it('a different customer, or no customer', async () => {
    expect(await refused(withRows({}, { customer_id: 'another-customer' }))).toEqual({
      ok: false, code: 'INVOICE_CREDIT_LINK_CUSTOMER_MISMATCH',
    })
    expect(await refused(withRows({ customer_id: null }, { customer_id: null }))).toMatchObject({
      code: 'INVOICE_CREDIT_LINK_CUSTOMER_MISMATCH',
    })
  })

  it('a different currency, and a foreign pair at different rates', async () => {
    expect(await refused(withRows({}, { currency: 'EUR', exchange_rate: 11.2 }))).toEqual({
      ok: false, code: 'INVOICE_CREDIT_LINK_CURRENCY_MISMATCH', details: { reason: 'currency' },
    })
    expect(
      await refused(withRows({ currency: 'EUR', exchange_rate: 11.2 }, { currency: 'EUR', exchange_rate: 11.5 })),
    ).toEqual({ ok: false, code: 'INVOICE_CREDIT_LINK_CURRENCY_MISMATCH', details: { reason: 'exchange_rate' } })
  })

  it('a null currency reads as kronor on both sides', async () => {
    const { run } = withRows({ currency: null }, { currency: 'SEK' })
    expect(await run()).toMatchObject({ ok: true, currency: 'SEK' })
  })

  it('a credit larger than what the invoice asks for', async () => {
    expect(await refused(withRows({}, { total: -12500.01 }))).toEqual({
      ok: false,
      code: 'INVOICE_CREDIT_LINK_AMOUNT_MISMATCH',
      details: { reason: 'exceeds_open_amount', credit_amount: 12500.01, open_amount: 12500 },
    })
  })

  it('a partial credit', async () => {
    expect(await refused(withRows({}, { total: -5000 }))).toEqual({
      ok: false,
      code: 'INVOICE_CREDIT_LINK_AMOUNT_MISMATCH',
      details: { reason: 'partial_credit', credit_amount: 5000, open_amount: 12500 },
    })
  })

  it('a credit note that is already linked, to this invoice or another', async () => {
    expect(await refused(withRows({}, { credited_invoice_id: INVOICE_ID }))).toEqual({
      ok: false,
      code: 'INVOICE_CREDIT_LINK_ALREADY_LINKED',
      details: { credited_invoice_id: INVOICE_ID, same_invoice: true },
    })
    expect(await refused(withRows({}, { credited_invoice_id: 'another-invoice' }))).toMatchObject({
      code: 'INVOICE_CREDIT_LINK_ALREADY_LINKED',
      details: { same_invoice: false },
    })
  })

  it('a document that is not an issued, unused credit note', async () => {
    const code = 'INVOICE_CREDIT_LINK_NOT_A_CREDIT_NOTE'
    expect(await refused(withRows({}, { total: 12500 }))).toEqual({ ok: false, code, details: { reason: 'not_negative' } })
    expect(await refused(withRows({}, { document_type: 'quote' }))).toEqual({ ok: false, code, details: { reason: 'not_an_invoice' } })
    for (const status of ['draft', 'cancelled', 'paid']) {
      expect(await refused(withRows({}, { status }))).toEqual({ ok: false, code, details: { reason: 'status', status } })
    }
    expect(await refused(withRows({}, { paid_amount: -12500 }))).toEqual({ ok: false, code, details: { reason: 'refunded' } })
  })

  it('an original that is not an issued sales invoice still to be credited', async () => {
    const code = 'INVOICE_CREDIT_LINK_ORIGINAL_NOT_OPEN'
    for (const status of ['draft', 'cancelled', 'credited', 'written_off']) {
      expect(await refused(withRows({ status }))).toEqual({ ok: false, code, details: { reason: 'status', status } })
    }
    expect(await refused(withRows({ document_type: 'proforma' }))).toEqual({ ok: false, code, details: { reason: 'not_an_invoice' } })
    expect(await refused(withRows({ total: -100 }))).toEqual({ ok: false, code, details: { reason: 'is_credit_note' } })
  })

  it('an original that already carries a credit note', async () => {
    const sibling = { ...CREDIT_NOTE, id: 'sibling', credited_invoice_id: INVOICE_ID }
    expect(await refused(createWorld({ invoices: [{ ...ORIGINAL }, { ...CREDIT_NOTE }, sibling] }))).toEqual({
      ok: false, code: 'INVOICE_CREDIT_LINK_ORIGINAL_NOT_OPEN', details: { reason: 'has_credit_note' },
    })
    // A cancelled credit note credits nothing.
    const cancelled = createWorld({ invoices: [{ ...ORIGINAL }, { ...CREDIT_NOTE }, { ...sibling, status: 'cancelled' }] })
    expect(await cancelled.run()).toMatchObject({ ok: true })
  })

  describe('a pair an ordinary credit would have booked', () => {
    const code = 'INVOICE_CREDIT_LINK_BOOKING_REQUIRED'

    it('faktureringsmetoden, also when no method is stored', async () => {
      expect(await refused(createWorld({ accountingMethod: 'accrual' }))).toEqual({ ok: false, code, details: { reason: 'accrual_method' } })
      expect(await refused(createWorld({ accountingMethod: null }))).toEqual({ ok: false, code, details: { reason: 'accrual_method' } })
    })

    it('an original with a verifikat or a payment', async () => {
      const paidOrBooked: Row[] = [
        { journal_entry_id: 'entry-1' },
        { status: 'paid', paid_amount: 12500 },
        { status: 'partially_paid', paid_amount: 2500 },
        { paid_at: '2026-01-15T00:00:00Z' },
        { paid_amount: 0.01 },
      ]
      for (const original of paidOrBooked) {
        expect(await refused(withRows(original))).toEqual({ ok: false, code, details: { reason: 'original_paid_or_booked' } })
      }
    })

    it('a credit note with a verifikat', async () => {
      expect(await refused(withRows({}, { journal_entry_id: 'entry-2' }))).toEqual({ ok: false, code, details: { reason: 'credit_note_booked' } })
    })

    it('ROT/RUT on either document', async () => {
      expect(await refused(withRows({ deduction_total: 3000 }))).toEqual({ ok: false, code, details: { reason: 'rot_rut' } })
      expect(await refused(withRows({}, { deduction_total: -3000 }))).toEqual({ ok: false, code, details: { reason: 'rot_rut' } })
    })

    it('an original with a kundförlust decision', async () => {
      expect(await refused(createWorld({ writeOffs: [{ id: 'decision-1' }] }))).toEqual({
        ok: false, code, details: { reason: 'customer_loss_decision' },
      })
    })
  })

  it('a failed read', async () => {
    expect(await refused(createWorld({ readError: { message: 'boom', code: 'XX000' } }))).toEqual({
      ok: false, code: 'DB_ERROR', cause: { message: 'boom', code: 'XX000' },
    })
  })
})

describe('linkCreditNoteToInvoice: races', () => {
  it('a credit note linked by someone else between the read and the write is left as it is', async () => {
    const { run, row, updates } = createWorld({
      beforeUpdate: { 1: (world) => Object.assign(world.invoices[1], { credited_invoice_id: 'another-invoice' }) },
    })
    expect(await run()).toEqual({ ok: false, code: 'INVOICE_CREDIT_LINK_RACE' })
    expect(updates).toHaveLength(1)
    expect(row(CREDIT_ID)).toMatchObject({ credited_invoice_id: 'another-invoice', status: 'credited' })
    expect(row(INVOICE_ID).status).toBe('overdue')
    expect(created).not.toHaveBeenCalled()
  })

  it('an original that changed before its status write gets the link undone', async () => {
    const { run, row, updates } = createWorld({
      beforeUpdate: { 2: (world) => Object.assign(world.invoices[0], { status: 'cancelled' }) },
    })
    expect(await run()).toEqual({ ok: false, code: 'INVOICE_CREDIT_LINK_RACE' })
    expect(updates).toHaveLength(3)
    expect(row(CREDIT_ID)).toMatchObject({ credited_invoice_id: null, status: 'credited' })
    expect(row(INVOICE_ID).status).toBe('cancelled')
    expect(created).not.toHaveBeenCalled()
  })

  it('the credit cap of the schema refusing the pair is an amount refusal', async () => {
    const { run, row } = createWorld({ linkError: { message: 'cap', code: '23514' } })
    expect(await run()).toMatchObject({
      ok: false, code: 'INVOICE_CREDIT_LINK_AMOUNT_MISMATCH', details: { reason: 'credit_cap' },
    })
    expect(row(INVOICE_ID).status).toBe('overdue')
  })
})

describe('linkCreditNoteToInvoice: a credit already booked by its refund (kontantmetoden)', () => {
  const VOUCHER_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
  const PAID_ORIGINAL: Row = { status: 'paid', paid_amount: 12500, remaining_amount: 0, paid_at: '2026-01-20T12:00:00Z' }
  // An imported credit note the provider showed neither as sent nor as booked.
  const DRAFT_CREDIT: Row = { status: 'draft', remaining_amount: -12500, invoice_date: '2026-02-10' }
  const YEAR: Row = { id: 'fy-2026', company_id: COMPANY_ID, period_start: '2026-01-01', period_end: '2026-12-31' }
  const VOUCHER: Row = {
    id: VOUCHER_ID,
    company_id: COMPANY_ID,
    status: 'posted',
    source_type: 'import',
    entry_date: '2026-02-10',
    voucher_series: 'C',
    voucher_number: 7,
    fiscal_period_id: 'fy-2026',
    reversed_by_id: null,
  }
  // The refund that took the sale back: Dr 3001 + 2611 / Cr 1930.
  const REFUND_LINES = [
    { id: 'l1', account_number: '1930', debit_amount: 0, credit_amount: 12500 },
    { id: 'l2', account_number: '3001', debit_amount: 10000, credit_amount: 0 },
    { id: 'l3', account_number: '2611', debit_amount: 2500, credit_amount: 0 },
  ]

  function refundWorld(original: Row = {}, creditNote: Row = {}, rest: Partial<World> = {}, voucher: Row = {}) {
    return withRows({ ...PAID_ORIGINAL, ...original }, { ...DRAFT_CREDIT, ...creditNote }, {
      entries: [{ ...VOUCHER, ...voucher }],
      periods: [{ ...YEAR }],
      ...rest,
    })
  }

  beforeEach(() => {
    mocks.lines = REFUND_LINES.map((line) => ({ ...line }))
    mocks.lineAccounts = []
    mocks.recordInvoicePaymentRow.mockImplementation(async () => ({ ok: true, id: 'payment-row-1' }))
  })

  it('links the pair to the verifikat, records the refund on the credit note and books nothing', async () => {
    const { run, row, updates } = refundWorld()
    const result = await run(false, VOUCHER_ID)

    expect(result).toMatchObject({
      ok: true,
      dryRun: false,
      creditAmount: 12500,
      openAmount: 0,
      journalEntry: { id: VOUCHER_ID, entryDate: '2026-02-10', voucher: 'C7' },
    })
    // The credit note carries the verifikat as its own (nothing books it
    // again) and is settled by it, as one issued and refunded here.
    expect(row(CREDIT_ID)).toMatchObject({
      credited_invoice_id: INVOICE_ID,
      status: 'sent',
      journal_entry_id: VOUCHER_ID,
      paid_amount: -12500,
      paid_at: '2026-02-10T12:00:00Z',
    })
    expect(row(INVOICE_ID)).toMatchObject({ status: 'credited', paid_amount: 12500, remaining_amount: 0 })
    // The refund's date and verifikat, as the refund door records one.
    expect(mocks.recordInvoicePaymentRow).toHaveBeenCalledTimes(1)
    expect(mocks.recordInvoicePaymentRow.mock.calls[0][1]).toMatchObject({
      companyId: COMPANY_ID,
      invoice: { id: CREDIT_ID, paid_amount: 0 },
      paymentDate: '2026-02-10',
      newPaidAmount: -12500,
      journalEntryId: VOUCHER_ID,
      source: 'link',
      linkBasis: { basis: 'user_confirmed' },
    })
    expect(updates.map((u) => u.table)).toEqual(['invoices', 'invoices'])
    expect(updates[0].filters).toEqual(
      expect.arrayContaining([
        { op: 'is', column: 'credited_invoice_id', value: null },
        { op: 'is', column: 'journal_entry_id', value: null },
        { op: 'eq', column: 'status', value: 'draft' },
      ]),
    )
    expect(created).toHaveBeenCalledTimes(1)
  })

  it('links a credit note that rests at sent too', async () => {
    const { run, row } = refundWorld({}, { status: 'sent' })
    expect(await run(false, VOUCHER_ID)).toMatchObject({ ok: true })
    expect(row(CREDIT_ID)).toMatchObject({ status: 'sent', journal_entry_id: VOUCHER_ID })
  })

  it('reads a debit on an account the original posts to as the sale taken back', async () => {
    mocks.lines = [
      { id: 'l1', account_number: '1930', debit_amount: 0, credit_amount: 12500 },
      { id: 'l2', account_number: '2420', debit_amount: 12500, credit_amount: 0 },
    ]
    mocks.lineAccounts = ['2420']
    expect(await refundWorld().run(false, VOUCHER_ID)).toMatchObject({ ok: true })
  })

  it('links a card refund booked on the claim on the card acquirer (1686, or 1580 in BAS 2025)', async () => {
    for (const claim of ['1686', '1580']) {
      mocks.lines = [
        { id: 'l1', account_number: claim, debit_amount: 0, credit_amount: 12500 },
        { id: 'l2', account_number: '3001', debit_amount: 10000, credit_amount: 0 },
        { id: 'l3', account_number: '2611', debit_amount: 2500, credit_amount: 0 },
      ]
      mocks.recordInvoicePaymentRow.mockClear()
      const { run, row } = refundWorld()
      expect(await run(false, VOUCHER_ID)).toMatchObject({ ok: true, creditAmount: 12500, journalEntry: { id: VOUCHER_ID } })
      // Settled by the verifikat, as a credit note refunded from 19xx is.
      expect(row(CREDIT_ID)).toMatchObject({ status: 'sent', journal_entry_id: VOUCHER_ID, paid_amount: -12500 })
      expect(row(INVOICE_ID)).toMatchObject({ status: 'credited' })
      expect(mocks.recordInvoicePaymentRow.mock.calls[0][1]).toMatchObject({
        paymentDate: '2026-02-10',
        newPaidAmount: -12500,
        journalEntryId: VOUCHER_ID,
      })
    }
  })

  it('links a card refund booked on an account the company\'s webshop store books a payment method to', async () => {
    mocks.lines = [
      { id: 'l1', account_number: '1687', debit_amount: 0, credit_amount: 12500 },
      { id: 'l2', account_number: '3001', debit_amount: 10000, credit_amount: 0 },
      { id: 'l3', account_number: '2611', debit_amount: 2500, credit_amount: 0 },
    ]
    const stores = [{ company_id: COMPANY_ID, payment_method_account_map: { klarna: { mode: 'book', account: '1687' } } }]
    const { run, row } = refundWorld({}, {}, { stores })
    expect(await run(false, VOUCHER_ID)).toMatchObject({ ok: true, creditAmount: 12500, journalEntry: { id: VOUCHER_ID } })
    expect(row(CREDIT_ID)).toMatchObject({ status: 'sent', journal_entry_id: VOUCHER_ID, paid_amount: -12500 })
    expect(row(INVOICE_ID)).toMatchObject({ status: 'credited' })
  })

  it('a dry run checks the verifikat too and writes nothing', async () => {
    const { run, row, updates } = refundWorld()
    expect(await run(true, VOUCHER_ID)).toMatchObject({ ok: true, dryRun: true, journalEntry: { id: VOUCHER_ID } })
    expect(updates).toEqual([])
    expect(mocks.recordInvoicePaymentRow).not.toHaveBeenCalled()
    expect(row(CREDIT_ID).status).toBe('draft')
  })

  it('without the verifikat the paid original is still refused, and a draft is not linkable', async () => {
    expect(await refundWorld({}, { status: 'sent' }).run()).toEqual({
      ok: false, code: 'INVOICE_CREDIT_LINK_BOOKING_REQUIRED', details: { reason: 'original_paid_or_booked' },
    })
    expect(await refundWorld().run()).toEqual({
      ok: false, code: 'INVOICE_CREDIT_LINK_NOT_A_CREDIT_NOTE', details: { reason: 'status', status: 'draft' },
    })
  })

  describe('refusals, none of which writes', () => {
    const code = 'INVOICE_CREDIT_LINK_VOUCHER_UNSUITABLE'
    async function refused(setup: ReturnType<typeof createWorld>) {
      const result = await setup.run(false, VOUCHER_ID)
      expect(setup.updates).toEqual([])
      expect(mocks.recordInvoicePaymentRow).not.toHaveBeenCalled()
      expect(created).not.toHaveBeenCalled()
      return result
    }

    it('faktureringsmetoden, also when no method is stored', async () => {
      expect(await refused(refundWorld({}, {}, { accountingMethod: 'accrual' }))).toEqual({ ok: false, code, details: { reason: 'accrual_method' } })
      expect(await refused(refundWorld({}, {}, { accountingMethod: null }))).toEqual({ ok: false, code, details: { reason: 'accrual_method' } })
    })

    it('an original not paid in full: nothing went back', async () => {
      const unpaid = { status: 'overdue', paid_amount: 0, remaining_amount: 12500, paid_at: null }
      expect(await refused(refundWorld(unpaid))).toEqual({ ok: false, code, details: { reason: 'original_not_paid' } })
      const part = { status: 'partially_paid', paid_amount: 2500, remaining_amount: 10000 }
      expect(await refused(refundWorld(part))).toEqual({ ok: false, code, details: { reason: 'original_not_paid' } })
    })

    it('a foreign pair', async () => {
      const eur = { currency: 'EUR', exchange_rate: 11.2 }
      expect(await refused(refundWorld(eur, eur))).toEqual({ ok: false, code, details: { reason: 'foreign_currency' } })
    })

    it('a credit note the migration settled, an unnumbered draft, or one with a verifikat of its own', async () => {
      const status = 'INVOICE_CREDIT_LINK_NOT_A_CREDIT_NOTE'
      expect(await refused(refundWorld({}, { status: 'credited' }))).toEqual({ ok: false, code: status, details: { reason: 'status', status: 'credited' } })
      expect(await refused(refundWorld({}, { invoice_number: ' ' }))).toEqual({ ok: false, code: status, details: { reason: 'status', status: 'draft' } })
      expect(await refused(refundWorld({}, { journal_entry_id: 'entry-2' }))).toEqual({
        ok: false, code: 'INVOICE_CREDIT_LINK_BOOKING_REQUIRED', details: { reason: 'credit_note_booked' },
      })
    })

    it('a partial credit of the paid invoice', async () => {
      expect(await refused(refundWorld({}, { total: -5000 }))).toEqual({
        ok: false,
        code: 'INVOICE_CREDIT_LINK_AMOUNT_MISMATCH',
        details: { reason: 'partial_credit', credit_amount: 5000, open_amount: 12500 },
      })
    })

    it('a verifikat that is missing, not posted, reversed, a storno or an ingående balans', async () => {
      expect(await refused(refundWorld({}, {}, { entries: [] }))).toEqual({ ok: false, code, details: { reason: 'not_found' } })
      expect(await refused(refundWorld({}, {}, {}, { company_id: 'another-company' }))).toEqual({ ok: false, code, details: { reason: 'not_found' } })
      for (const voucher of [{ status: 'cancelled' }, { reversed_by_id: 'storno-1' }, { source_type: 'storno' }, { source_type: 'opening_balance' }]) {
        expect(await refused(refundWorld({}, {}, {}, voucher))).toEqual({ ok: false, code, details: { reason: 'not_posted' } })
      }
    })

    it('a verifikat that does not pay the whole credit back from 19xx, or touches kundfordringar', async () => {
      mocks.lines = [
        { id: 'l1', account_number: '1930', debit_amount: 0, credit_amount: 12000 },
        { id: 'l2', account_number: '3001', debit_amount: 12000, credit_amount: 0 },
      ]
      expect(await refused(refundWorld())).toEqual({ ok: false, code, details: { reason: 'not_a_refund' } })
      // Dr 1510 / Cr 1930: the refund of a credit booked on 1510 elsewhere.
      mocks.lines = [
        { id: 'l1', account_number: '1930', debit_amount: 0, credit_amount: 12500 },
        { id: 'l2', account_number: '1510', debit_amount: 12500, credit_amount: 0 },
      ]
      expect(await refused(refundWorld())).toEqual({ ok: false, code, details: { reason: 'not_a_refund' } })
    })

    it('a verifikat that takes back no sale, or does more than that', async () => {
      const shapes = [
        // A loan repaid.
        [['1930', 0, 12500], ['2893', 12500, 0]],
        // A cost paid that happens to debit the öresavrundning.
        [['1930', 0, 12500], ['3740', 0.25, 0], ['6110', 12499.75, 0]],
        // A sale taken back beside a cost.
        [['1930', 0, 12500], ['3001', 10000, 0], ['2611', 2000, 0], ['6570', 500, 0]],
      ] as const
      for (const shape of shapes) {
        mocks.lines = shape.map(([account_number, debit_amount, credit_amount], i) => ({ id: `l${i}`, account_number, debit_amount, credit_amount }))
        expect(await refused(refundWorld())).toEqual({ ok: false, code, details: { reason: 'no_sale_reversal' } })
      }
    })

    it('a verifikat dated ahead of today, or in another räkenskapsår than the credit note', async () => {
      expect(await refused(refundWorld({}, {}, {}, { entry_date: '2999-01-01' }))).toEqual({ ok: false, code, details: { reason: 'future_date' } })
      // Owed back on the year's last day: the year-end booking needs it unlinked.
      expect(await refused(refundWorld({}, { invoice_date: '2025-12-15' }))).toEqual({ ok: false, code, details: { reason: 'other_fiscal_year' } })
      expect(await refused(refundWorld({}, {}, { periods: [] }))).toEqual({ ok: false, code, details: { reason: 'other_fiscal_year' } })
    })

    it('what left 19xx is read net of a 19xx debit on the same verifikat', async () => {
      mocks.lines = [
        { id: 'l1', account_number: '1930', debit_amount: 0, credit_amount: 12500 },
        { id: 'l2', account_number: '1931', debit_amount: 500, credit_amount: 0 },
        { id: 'l3', account_number: '3001', debit_amount: 9600, credit_amount: 0 },
        { id: 'l4', account_number: '2611', debit_amount: 2400, credit_amount: 0 },
      ]
      expect(await refused(refundWorld())).toEqual({ ok: false, code, details: { reason: 'not_a_refund' } })
    })

    it('a card refund that does not pay the whole credit back from the claim', async () => {
      mocks.lines = [
        { id: 'l1', account_number: '1686', debit_amount: 0, credit_amount: 12000 },
        { id: 'l2', account_number: '3001', debit_amount: 9600, credit_amount: 0 },
        { id: 'l3', account_number: '2611', debit_amount: 2400, credit_amount: 0 },
      ]
      expect(await refused(refundWorld())).toEqual({ ok: false, code, details: { reason: 'not_a_refund' } })
    })

    it('a card refund whose claim is paid back to the acquirer from 19xx in the same verifikat', async () => {
      mocks.lines = [
        { id: 'l1', account_number: '1686', debit_amount: 0, credit_amount: 12500 },
        { id: 'l2', account_number: '3001', debit_amount: 10000, credit_amount: 0 },
        { id: 'l3', account_number: '2611', debit_amount: 2500, credit_amount: 0 },
        { id: 'l4', account_number: '1686', debit_amount: 12500, credit_amount: 0 },
        { id: 'l5', account_number: '1930', debit_amount: 0, credit_amount: 12500 },
      ]
      expect(await refused(refundWorld())).toEqual({ ok: false, code, details: { reason: 'no_sale_reversal' } })
    })

    it('a card refund on an account no store of the company maps, or on another company\'s store account', async () => {
      mocks.lines = [
        { id: 'l1', account_number: '1687', debit_amount: 0, credit_amount: 12500 },
        { id: 'l2', account_number: '3001', debit_amount: 10000, credit_amount: 0 },
        { id: 'l3', account_number: '2611', debit_amount: 2500, credit_amount: 0 },
      ]
      expect(await refused(refundWorld())).toEqual({ ok: false, code, details: { reason: 'not_a_refund' } })
      const elsewhere = [{ company_id: 'another-company', payment_method_account_map: { klarna: { mode: 'book', account: '1687' } } }]
      expect(await refused(refundWorld({}, {}, { stores: elsewhere }))).toEqual({ ok: false, code, details: { reason: 'not_a_refund' } })
    })

    it('a card refund on the store\'s claim account paid back to the provider from 19xx in the same verifikat', async () => {
      mocks.lines = [
        { id: 'l1', account_number: '1687', debit_amount: 0, credit_amount: 12500 },
        { id: 'l2', account_number: '3001', debit_amount: 10000, credit_amount: 0 },
        { id: 'l3', account_number: '2611', debit_amount: 2500, credit_amount: 0 },
        { id: 'l4', account_number: '1687', debit_amount: 12500, credit_amount: 0 },
        { id: 'l5', account_number: '1930', debit_amount: 0, credit_amount: 12500 },
      ]
      const stores = [{ company_id: COMPANY_ID, payment_method_account_map: { klarna: { mode: 'book', account: '1687' } } }]
      expect(await refused(refundWorld({}, {}, { stores }))).toEqual({ ok: false, code, details: { reason: 'no_sale_reversal' } })
    })

    it('a verifikat another document already uses', async () => {
      const use = { company_id: COMPANY_ID, journal_entry_id: VOUCHER_ID }
      expect(await refused(refundWorld({}, {}, { payments: [{ id: 'p1', ...use }] }))).toEqual({ ok: false, code, details: { reason: 'in_use' } })
      expect(await refused(refundWorld({}, {}, { supplierPayments: [{ id: 's1', ...use }] }))).toEqual({ ok: false, code, details: { reason: 'in_use' } })
      const other = { ...ORIGINAL, id: 'other-invoice', invoice_number: '900', journal_entry_id: VOUCHER_ID }
      const world = refundWorld()
      world.world.invoices.push(other)
      expect(await refused(world)).toEqual({ ok: false, code, details: { reason: 'in_use' } })
    })
  })

  describe('races', () => {
    it('a refund row that cannot be written puts the credit note back as it was', async () => {
      mocks.recordInvoicePaymentRow.mockImplementation(async () => ({ ok: false, error: 'duplicate', code: '23505' }))
      const { run, row } = refundWorld()
      expect(await run(false, VOUCHER_ID)).toEqual({ ok: false, code: 'DB_ERROR', cause: { message: 'duplicate', code: '23505' } })
      expect(row(CREDIT_ID)).toMatchObject({ credited_invoice_id: null, status: 'draft', journal_entry_id: null, paid_amount: 0 })
      expect(row(INVOICE_ID).status).toBe('paid')
      expect(created).not.toHaveBeenCalled()
    })

    it('an original that changed before its status write removes the refund row and the link', async () => {
      const { run, row } = refundWorld({}, {}, {
        beforeUpdate: { 2: (world) => Object.assign(world.invoices[0], { status: 'cancelled' }) },
      })
      expect(await run(false, VOUCHER_ID)).toEqual({ ok: false, code: 'INVOICE_CREDIT_LINK_RACE' })
      expect(mocks.removeInvoicePaymentRow).toHaveBeenCalledWith(expect.anything(), COMPANY_ID, 'payment-row-1')
      expect(row(CREDIT_ID)).toMatchObject({ credited_invoice_id: null, status: 'draft', journal_entry_id: null, paid_amount: 0, paid_at: null })
    })

    it('a refund row that cannot be removed keeps the credit note settled by it', async () => {
      mocks.removeInvoicePaymentRow.mockResolvedValueOnce(false)
      const { run, row } = refundWorld({}, {}, {
        beforeUpdate: { 2: (world) => Object.assign(world.invoices[0], { status: 'cancelled' }) },
      })
      expect(await run(false, VOUCHER_ID)).toEqual({ ok: false, code: 'INVOICE_CREDIT_LINK_RACE' })
      expect(row(CREDIT_ID)).toMatchObject({ credited_invoice_id: INVOICE_ID, status: 'sent', journal_entry_id: VOUCHER_ID, paid_amount: -12500 })
    })
  })
})
