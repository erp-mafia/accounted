/**
 * Partial credit (lib/invoices/partial-credit.ts and creditInvoice with
 * `lines`): a kreditfaktura of chosen rows and quantities. The credited rows
 * are priced by the invoice row rules, a row is never credited past what is
 * left of it, the original keeps its payment state with a lower open amount
 * until its credit notes cover it, and the credit that covers it moves it to
 * 'credited'. A full credit is in credit-invoice.test.ts, but for the
 * öresavrundning it takes back, which has one rule for both.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createRowsMockSupabase, createTableMockSupabase } from '@/tests/helpers'
import { eventBus } from '@/lib/events'
import type { Logger } from '@/lib/logger'
import { getDisplayTotal } from '@/lib/bookkeeping/invoice-rounding'
import { roundOre } from '@/lib/money'

const mocks = vi.hoisted(() => ({
  checkPeriodLock: vi.fn(),
  createJournalEntry: vi.fn(),
  findFiscalPeriod: vi.fn(),
  cancelSchedulesForSource: vi.fn(),
  renderInvoicePdfBuffer: vi.fn(),
  uploadDocument: vi.fn(),
}))

// The restore of an unbooked draft asks the books on the service role first:
// here they hold no verifikat for the invoice.
vi.mock('@/lib/supabase/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/supabase/server')>()),
  createServiceClient: () => noBooks.supabase,
}))
const noBooks = createRowsMockSupabase({ journal_entries: [] })

vi.mock('@/lib/api/v1/check-period-lock', () => ({ checkPeriodLock: mocks.checkPeriodLock }))
vi.mock('@/lib/bookkeeping/engine', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/engine')>()),
  createJournalEntry: mocks.createJournalEntry,
  findFiscalPeriod: mocks.findFiscalPeriod,
}))
vi.mock('@/lib/bookkeeping/accruals/service', () => ({
  cancelSchedulesForSource: mocks.cancelSchedulesForSource,
}))
vi.mock('@/lib/invoices/render-invoice-pdf', () => ({ renderInvoicePdfBuffer: mocks.renderInvoicePdfBuffer }))
vi.mock('@/lib/core/documents/document-service', () => ({ uploadDocument: mocks.uploadDocument }))
vi.mock('@/lib/invoices/invoice-deliveries', () => ({ recordManualInvoiceDelivery: vi.fn() }))
vi.mock('@/lib/collections/forward-hook', () => ({ scheduleCollectionForwardDrain: vi.fn() }))

import { createCreditNoteDraft, creditInvoice, creditNoteRefusal, draftPartialCredit } from '../credit-invoice'
import {
  creditedByRow,
  creditedOreRounding,
  hasUnlinkedCreditNote,
  partialCreditLedgerRefusal,
  partialCreditOriginalRefusal,
  planPartialCredit,
  quantityLeftToCredit,
  sameQuantity,
  takesLastOfInvoice,
  type EarlierCreditNote,
} from '../partial-credit'
import { buildInvoicePreviewDraft } from '../preview-draft'
import type { Invoice, InvoiceItem } from '@/types'

const log: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => log }

const COMPANY_ID = 'company-1'
const USER_ID = 'user-1'
const ORIGINAL_ID = 'original-1'
const CREDIT_ID = 'credit-new'

function row(id: string, overrides: Partial<InvoiceItem> = {}): InvoiceItem {
  return {
    id,
    invoice_id: ORIGINAL_ID,
    sort_order: 0,
    line_type: 'product',
    description: 'Arbete',
    quantity: 10,
    unit: 'tim',
    unit_price: 1000,
    discount_percent: 0,
    line_total: 10000,
    vat_rate: 25,
    vat_amount: 2500,
    revenue_account: null,
    article_id: null,
    deduction_type: null,
    deduction_amount: 0,
    accrual_period_start: null,
    accrual_period_end: null,
    accrual_balance_account: null,
    dimensions: {},
    ...overrides,
  } as InvoiceItem
}

// 10 h arbete at 1 000 and 3 x 33,33 kr material, 25 % moms:
// 10 000 + 2 500 and 99,99 + 25,00 (24,9975 rounded); total 12 624,99.
const WORK = row('item-work')
const PARTS = row('item-parts', {
  sort_order: 1,
  description: 'Material',
  quantity: 3,
  unit: 'st',
  unit_price: 33.33,
  line_total: 99.99,
  vat_amount: 25,
})

const ORIGINAL = {
  id: ORIGINAL_ID,
  company_id: COMPANY_ID,
  invoice_number: 'F-1042',
  external_invoice_number: null,
  customer_id: 'customer-1',
  invoice_date: '2026-09-01',
  due_date: '2026-10-01',
  status: 'sent',
  document_type: 'invoice',
  credited_invoice_id: null,
  currency: 'SEK',
  exchange_rate: null,
  subtotal: 10099.99,
  subtotal_sek: 10099.99,
  vat_amount: 2525,
  vat_amount_sek: 2525,
  total: 12624.99,
  total_sek: 12624.99,
  ore_rounding: true,
  vat_treatment: 'standard_25',
  vat_rate: 25,
  moms_ruta: '05',
  deduction_total: 0,
  deduction_reclaimed_total: 0,
  journal_entry_id: 'je-original',
  paid_at: null,
  paid_amount: 0,
  remaining_amount: 12624.99,
  default_dimensions: {},
  customer: { id: 'customer-1', name: 'Kund' },
  items: [WORK, PARTS],
} as unknown as Invoice & { items: InvoiceItem[] }

const SETTINGS = { company_id: COMPANY_ID, company_name: 'Test AB', accounting_method: 'accrual', entity_type: 'aktiebolag' }

/** An issued partial credit note of `rows` (the original's sign), as the read gives it. */
function earlierNote(id: string, rows: Array<{ item: string; quantity: number; net: number; vat: number }>, status = 'sent') {
  const net = rows.reduce((sum, r) => sum + r.net, 0)
  const vat = rows.reduce((sum, r) => sum + r.vat, 0)
  return {
    id,
    status,
    creation_complete: true,
    total: -roundOre(net + vat),
    invoice_number: `KR-F-1042-${id.replace('kr-', '')}`,
    // Issued with its verifikat linked; a draft has none yet.
    journal_entry_id: status === 'draft' ? null : `je-${id}`,
    created_at: '2026-12-01T10:00:00Z',
    items: rows.map((r) => ({ credited_item_id: r.item, quantity: -r.quantity, line_total: -r.net, vat_amount: -r.vat, line_type: 'product' })),
  }
}

/**
 * The books as a table mock: the original, its credit notes (a new one is
 * added when the credit inserts it, with the rows it inserts), and every
 * write recorded.
 */
function books(
  options: {
    original?: Record<string, unknown>
    earlier?: EarlierCreditNote[]
    settings?: Record<string, unknown>
    extra?: Parameters<typeof createTableMockSupabase>[0]
    /** How many of the original's remaining writes a payment beats (it lands between read and write). */
    paymentRaces?: number
    /** Runs when the credit note's header is inserted: a concurrent credit can add its own then. */
    onHeaderInsert?: (notes: Array<Record<string, unknown>>) => void
    /** Runs right before a write to the original is matched: a concurrent payment can land then. */
    beforeOriginalWrite?: (original: Record<string, unknown>) => void
    /** Another credit note of the original took the öresavrundning at the same moment (the unique index). */
    oreTaken?: boolean
  } = {},
) {
  const state = {
    original: { ...ORIGINAL, ...(options.original ?? {}) } as Record<string, unknown>,
    notes: (options.earlier ?? []).map((note): Record<string, unknown> => ({ ...note })),
    inserted: null as Record<string, unknown> | null,
    insertedItems: [] as Array<Record<string, unknown>>,
  }
  let racesLeft = options.paymentRaces ?? 0
  const value = (calls: { method: string; args: unknown[] }[], column: string) =>
    calls.find((c) => c.method === 'eq' && c.args[0] === column)?.args[1]
  // A write's filters as PostgREST applies them: eq and in never match NULL.
  const matches = (row: Record<string, unknown>, calls: { method: string; args: unknown[] }[]) =>
    calls.every(({ method, args }) => {
      const [column, expected] = args as [string, unknown]
      const cell = row[column] ?? null
      if (method === 'eq') return cell !== null && String(cell) === String(expected)
      if (method === 'is') return cell === expected
      if (method === 'in') return cell !== null && (expected as unknown[]).map(String).includes(String(cell))
      return true
    })
  const invoices = (calls: { method: string; args: unknown[] }[]) => {
    const insert = calls.find((c) => c.method === 'insert')
    if (insert) {
      state.inserted = { ...(insert.args[0] as Record<string, unknown>), id: CREDIT_ID }
      state.notes.push({
        id: CREDIT_ID,
        status: 'draft',
        creation_complete: false,
        total: state.inserted.total,
        credited_ore_rounding: state.inserted.credited_ore_rounding ?? null,
        invoice_number: state.inserted.invoice_number,
        created_at: '2026-12-04T10:00:00Z',
        items: [],
      })
      options.onHeaderInsert?.(state.notes)
      return { data: { id: CREDIT_ID } }
    }
    if (calls.some((c) => c.method === 'delete')) {
      const id = value(calls, 'id')
      state.notes = state.notes.filter((note) => note.id !== id)
      if (id === CREDIT_ID) state.inserted = null
      return { data: null }
    }
    const update = calls.find((c) => c.method === 'update')
    if (update) {
      const patch = update.args[0] as Record<string, unknown>
      const id = value(calls, 'id')
      if (id === CREDIT_ID) {
        if (options.oreTaken && patch.credited_ore_rounding != null) {
          return { data: null, error: { code: '23505', message: 'idx_invoices_credited_ore_rounding_once' } }
        }
        const note = state.notes.find((n) => n.id === CREDIT_ID)!
        Object.assign(note, patch)
        Object.assign(state.inserted!, patch)
      } else if (id === ORIGINAL_ID) {
        if (racesLeft > 0 && 'remaining_amount' in patch && !('status' in patch)) {
          racesLeft--
          return { data: [] }
        }
        options.beforeOriginalWrite?.(state.original)
        if (!matches(state.original, calls)) return { data: [] }
        Object.assign(state.original, patch)
      }
      return { data: [{ id }] }
    }
    if (value(calls, 'credited_invoice_id') === ORIGINAL_ID) {
      const number = value(calls, 'invoice_number')
      return { data: number === undefined ? state.notes : (state.notes.find((note) => note.invoice_number === number) ?? null) }
    }
    if (value(calls, 'id') === ORIGINAL_ID) return { data: { ...state.original, credit_notes: state.notes } }
    if (value(calls, 'id') === CREDIT_ID) {
      return { data: { ...state.inserted, customer: ORIGINAL.customer, items: state.insertedItems, document_type: 'invoice' } }
    }
    const earlierNote = state.notes.find((note) => note.id === value(calls, 'id'))
    if (earlierNote) {
      return {
        data: { ...earlierNote, credited_invoice_id: ORIGINAL_ID, customer: ORIGINAL.customer, document_type: 'invoice', invoice_date: '2026-12-01' },
      }
    }
    return { data: null }
  }
  const invoiceItems = (calls: { method: string; args: unknown[] }[]) => {
    const insert = calls.find((c) => c.method === 'insert')
    if (insert) {
      state.insertedItems = insert.args[0] as Array<Record<string, unknown>>
      const note = state.notes.find((n) => n.id === CREDIT_ID)
      if (note) note.items = state.insertedItems
    }
    return { data: null }
  }
  const mock = createTableMockSupabase({
    invoices,
    invoice_items: invoiceItems,
    journal_entries: { data: null },
    company_settings: { data: { ...SETTINGS, ...(options.settings ?? {}) } },
    accrual_schedules: { data: null, count: 0 },
    invoice_write_offs: { data: [] },
    ...(options.extra ?? {}),
  })
  return { ...mock, state }
}

const ctx = (supabase: unknown) => ({ supabase: supabase as never, companyId: COMPANY_ID, userId: USER_ID, log })

/** The reversing verifikat createJournalEntry was asked for, per account. */
function entryLines() {
  const entry = mocks.createJournalEntry.mock.calls[0][3] as {
    source_type: string
    lines: Array<{ account_number: string; debit_amount: number; credit_amount: number }>
  }
  return entry.lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])
}

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
  mocks.checkPeriodLock.mockResolvedValue({ locked: false, fiscal_period_id: 'fp-1' })
  mocks.findFiscalPeriod.mockResolvedValue('fp-1')
  mocks.createJournalEntry.mockResolvedValue({ id: 'je-credit', voucher_series: 'A', voucher_number: 7 })
  mocks.cancelSchedulesForSource.mockResolvedValue({ cancelled: 0, failedReversals: 0 })
  mocks.renderInvoicePdfBuffer.mockResolvedValue({ buffer: Buffer.from('pdf') })
  mocks.uploadDocument.mockResolvedValue({ id: 'doc-1' })
})

describe('planPartialCredit', () => {
  it('prices a credited quantity by the invoice row rules', () => {
    const plan = planPartialCredit(ORIGINAL, [{ line_id: 'item-work', quantity: 2.5 }], [])
    expect(plan).toMatchObject({ ok: true, subtotal: 2500, vatAmount: 625, total: 3125 })
  })

  it('rounds odd quantities per row, and the last credit of a row takes exactly what is left of it', () => {
    // 1 x 33,33 at 25 %: VAT 8,3325, rounded 8,33. Three such credits would
    // reach 24,99 against the row's 25,00: the third takes the rest.
    const one = (earlier: EarlierCreditNote[]) => planPartialCredit(ORIGINAL, [{ line_id: 'item-parts', quantity: 1 }], earlier)
    expect(one([])).toMatchObject({ ok: true, subtotal: 33.33, vatAmount: 8.33, total: 41.66 })
    const first = earlierNote('kr-1', [{ item: 'item-parts', quantity: 1, net: 33.33, vat: 8.33 }])
    const second = earlierNote('kr-2', [{ item: 'item-parts', quantity: 1, net: 33.33, vat: 8.33 }])
    expect(one([first, second])).toMatchObject({ ok: true, subtotal: 33.33, vatAmount: 8.34, total: 41.67 })
    // 2 x 33,33: 66,66 and VAT 16,665 rounded half up to 16,67.
    expect(planPartialCredit(ORIGINAL, [{ line_id: 'item-parts', quantity: 2 }], [])).toMatchObject({
      ok: true,
      subtotal: 66.66,
      vatAmount: 16.67,
    })
  })

  it('refuses more than is left of a row: earlier active credits count, a cancelled one does not', () => {
    const earlier = earlierNote('kr-1', [{ item: 'item-work', quantity: 8, net: 8000, vat: 2000 }])
    expect(planPartialCredit(ORIGINAL, [{ line_id: 'item-work', quantity: 3 }], [earlier])).toEqual({
      ok: false,
      code: 'INVOICE_CREDIT_QUANTITY_EXCEEDS_REMAINING',
      details: { line_id: 'item-work', requested: 3, remaining: 2 },
    })
    expect(planPartialCredit(ORIGINAL, [{ line_id: 'item-work', quantity: 2 }], [earlier])).toMatchObject({ ok: true, total: 2500 })
    const cancelled = { ...earlier, status: 'cancelled' }
    expect(planPartialCredit(ORIGINAL, [{ line_id: 'item-work', quantity: 10 }], [cancelled])).toMatchObject({ ok: true, total: 12500 })
  })

  it.each([
    [[{ line_id: 'item-work', quantity: 1 }, { line_id: 'item-work', quantity: 1 }], 'duplicate_line'],
    [[{ line_id: 'not-a-row', quantity: 1 }], 'unknown_line'],
    [[{ line_id: 'item-work', quantity: 0 }], 'quantity_not_positive'],
  ])('refuses lines %o: %s', (lines, reason) => {
    expect(planPartialCredit(ORIGINAL, lines, [])).toMatchObject({ ok: false, code: 'INVOICE_CREDIT_LINES_INVALID', details: { reason } })
  })

  it('refuses a text row, and a credit of only a rabatt row (it would charge, not credit)', () => {
    const withText = { ...ORIGINAL, items: [...ORIGINAL.items, row('item-text', { line_type: 'text', quantity: 0, line_total: 0, vat_amount: 0 })] }
    expect(planPartialCredit(withText, [{ line_id: 'item-text', quantity: 1 }], [])).toMatchObject({ details: { reason: 'text_line' } })
    const withRabatt = { ...ORIGINAL, items: [row('item-rabatt', { quantity: 1, unit_price: -100, line_total: -100, vat_amount: -25 })] }
    expect(planPartialCredit(withRabatt, [{ line_id: 'item-rabatt', quantity: 1 }], [])).toMatchObject({
      details: { reason: 'credit_not_positive' },
    })
  })

  it('refuses beside a full credit note, whose rows carry no link', () => {
    const full = { id: 'kr-full', status: 'draft', creation_complete: true, total: -12624.99, items: [{ credited_item_id: null, quantity: -10, line_total: -10000, vat_amount: -2500 }] }
    expect(planPartialCredit(ORIGINAL, [{ line_id: 'item-work', quantity: 1 }], [full])).toMatchObject({
      ok: false,
      code: 'INVOICE_CREDIT_PARTIAL_NOT_SUPPORTED',
      details: { reason: 'unlinked_credit_note' },
    })
  })
})

describe('the first version refuses partial credit of', () => {
  const refusal = (original: object, journalEntryRequired = true) =>
    partialCreditOriginalRefusal({ ...ORIGINAL, ...original } as never, { journalEntryRequired })?.details.reason

  it('a foreign-currency invoice', () => expect(refusal({ currency: 'EUR' })).toBe('foreign_currency'))
  it('a ROT/RUT invoice', () => {
    expect(refusal({ deduction_total: 3750 })).toBe('rot_rut')
    expect(refusal({ items: [row('item-rot', { deduction_type: 'rot' })] })).toBe('rot_rut')
  })
  it('an invoice with periodisering', () => {
    expect(refusal({ items: [row('item-acc', { accrual_period_start: '2026-09-01', accrual_period_end: '2027-02-28', accrual_balance_account: '2970' })] })).toBe('accrual')
  })
  it('an unpaid invoice under kontantmetoden', () => expect(refusal({}, false)).toBe('cash_method_unpaid'))
  it('an invoice whose rows do not add up to its header', () => expect(refusal({ total: 12625 })).toBe('lines_not_header'))
  it('an invoice with a negative row: a returned quantity or a rabatt', () => {
    // 10 x 1 000 less 1 x 1 000: crediting all ten would pass the total.
    const returned = row('item-back', { sort_order: 1, quantity: -1, line_total: -1000, vat_amount: -250 })
    const rabatt = row('item-rabatt', { sort_order: 1, quantity: 1, unit_price: -1000, line_total: -1000, vat_amount: -250 })
    const header = { subtotal: 9000, vat_amount: 2250, total: 11250 }
    expect(refusal({ ...header, items: [WORK, returned] })).toBe('negative_rows')
    expect(refusal({ ...header, items: [WORK, rabatt] })).toBe('negative_rows')
  })
  it('nothing else', () => expect(refusal({})).toBeUndefined())

  it('an invoice with a periodisering schedule, and not one with öre in its total', async () => {
    const schedules = (count: number) => createTableMockSupabase({ accrual_schedules: { data: null, count } }).supabase as never
    expect(await partialCreditLedgerRefusal(schedules(1), COMPANY_ID, ORIGINAL))
      .toEqual({ code: 'INVOICE_CREDIT_PARTIAL_NOT_SUPPORTED', details: { reason: 'accrual' } })
    expect(await partialCreditLedgerRefusal(schedules(0), COMPANY_ID, ORIGINAL)).toBeNull()
  })

  it('answers each refusal from the credit before anything is written', async () => {
    const { supabase, calls } = books({ original: { currency: 'EUR', exchange_rate: 11.2 } })
    const result = await creditInvoice(ctx(supabase), ORIGINAL_ID, { lines: [{ line_id: 'item-work', quantity: 1 }] })
    expect(result).toEqual({ ok: false, code: 'INVOICE_CREDIT_PARTIAL_NOT_SUPPORTED', details: { reason: 'foreign_currency' } })
    expect(calls.some((c) => c.method === 'insert' || c.method === 'update')).toBe(false)
  })
})

describe('creditInvoice with lines', () => {
  /** An answer of an integer-total original costs no öre read. */
  const ROUND = {
    subtotal: 10000,
    subtotal_sek: 10000,
    vat_amount: 2500,
    vat_amount_sek: 2500,
    total: 12500,
    total_sek: 12500,
    remaining_amount: 12500,
    items: [WORK],
  }

  it('one partial: its own numbered credit note and verifikat, the original open for the rest', async () => {
    const { supabase, state } = books({ original: ROUND })
    const emitted: string[] = []
    eventBus.on('credit_note.created', async () => { emitted.push('credit_note.created') })

    const result = await creditInvoice(ctx(supabase), ORIGINAL_ID, { reason: 'Två timmar för mycket', lines: [{ line_id: 'item-work', quantity: 2 }] })

    expect(result).toMatchObject({ ok: true, creditNoteId: CREDIT_ID, journalEntryId: 'je-credit' })
    expect(state.inserted).toMatchObject({
      invoice_number: 'KR-F-1042-1',
      credited_invoice_id: ORIGINAL_ID,
      subtotal: -2000,
      vat_amount: -500,
      total: -2500,
      ore_rounding: false,
      notes: 'Två timmar för mycket',
    })
    expect(state.insertedItems).toEqual([
      expect.objectContaining({ credited_item_id: 'item-work', quantity: -2, unit_price: 1000, line_total: -2000, vat_amount: -500, vat_rate: 25 }),
    ])
    // Its own verifikat, from its own rows: Dr 3001 2 000, Dr 2611 500, Cr 1510 2 500.
    expect(entryLines()).toEqual([
      ['3001', 2000, 0],
      ['2611', 500, 0],
      ['1510', 0, 2500],
    ])
    // The original keeps its status; what is open on it is 12 500 - 2 500.
    expect(state.original).toMatchObject({ status: 'sent', remaining_amount: 10000 })
    // Its periodiseringar are not touched by a partial credit.
    expect(mocks.cancelSchedulesForSource).not.toHaveBeenCalled()
    expect(emitted).toEqual(['credit_note.created'])
  })

  it('two partials up to the whole: the second takes the rest and moves the original to credited', async () => {
    const first = earlierNote('kr-1', [{ item: 'item-work', quantity: 4, net: 4000, vat: 1000 }])
    const { supabase, state } = books({ original: { ...ROUND, remaining_amount: 7500 }, earlier: [first] })

    const result = await creditInvoice(ctx(supabase), ORIGINAL_ID, { lines: [{ line_id: 'item-work', quantity: 6 }] })

    expect(result).toMatchObject({ ok: true, creditNoteId: CREDIT_ID })
    expect(state.inserted).toMatchObject({ invoice_number: 'KR-F-1042-2', total: -7500 })
    expect(state.original).toMatchObject({ status: 'credited', remaining_amount: 0 })
    expect(mocks.cancelSchedulesForSource).toHaveBeenCalled()
  })

  it('odd quantities: three credits of one unit each add up to the row, and the third covers the invoice', async () => {
    const original = { ...ORIGINAL, items: [PARTS], subtotal: 99.99, subtotal_sek: 99.99, vat_amount: 25, vat_amount_sek: 25, total: 124.99, total_sek: 124.99, remaining_amount: 41.67 }
    const earlier = [
      earlierNote('kr-1', [{ item: 'item-parts', quantity: 1, net: 33.33, vat: 8.33 }]),
      earlierNote('kr-2', [{ item: 'item-parts', quantity: 1, net: 33.33, vat: 8.33 }]),
    ]
    // 124,99 has öre: the issue booked none here.
    const { supabase, state } = books({ original, earlier, extra: { 'rpc:invoice_issue_receivable_sek': { data: [] } } })

    const result = await creditInvoice(ctx(supabase), ORIGINAL_ID, { lines: [{ line_id: 'item-parts', quantity: 1 }] })

    expect(result).toMatchObject({ ok: true })
    expect(state.inserted).toMatchObject({ invoice_number: 'KR-F-1042-3', subtotal: -33.33, vat_amount: -8.34, total: -41.67 })
    expect(state.original).toMatchObject({ status: 'credited', remaining_amount: 0 })
  })

  it('refuses a quantity above what is left of the row before anything is written', async () => {
    const first = earlierNote('kr-1', [{ item: 'item-work', quantity: 9, net: 9000, vat: 2250 }])
    const { supabase, state } = books({ original: { ...ROUND, remaining_amount: 1250 }, earlier: [first] })

    const result = await creditInvoice(ctx(supabase), ORIGINAL_ID, { lines: [{ line_id: 'item-work', quantity: 2 }] })

    expect(result).toEqual({
      ok: false,
      code: 'INVOICE_CREDIT_QUANTITY_EXCEEDS_REMAINING',
      details: { line_id: 'item-work', requested: 2, remaining: 1 },
    })
    expect(state.inserted).toBeNull()
  })

  it('a paid invoice keeps status paid and nothing open: the credit is the customer\'s to get back', async () => {
    const { supabase, state } = books({ original: { ...ROUND, status: 'paid', paid_amount: 12500, remaining_amount: 0 } })

    const result = await creditInvoice(ctx(supabase), ORIGINAL_ID, { lines: [{ line_id: 'item-work', quantity: 1 }] })

    expect(result).toMatchObject({ ok: true })
    expect(state.original).toMatchObject({ status: 'paid', remaining_amount: 0, paid_amount: 12500 })
  })

  it('an original whose paid_amount was never written (NULL: nothing paid) has its open amount lowered', async () => {
    // invoices.paid_amount has no default: an issued invoice nobody has paid
    // can carry NULL there, and paid_amount = 0 never matches a NULL.
    const { supabase, state } = books({ original: { ...ROUND, paid_amount: null } })

    const result = await creditInvoice(ctx(supabase), ORIGINAL_ID, { lines: [{ line_id: 'item-work', quantity: 2 }] })

    expect(result).toMatchObject({ ok: true, creditNoteId: CREDIT_ID, journalEntryId: 'je-credit' })
    expect(state.original).toMatchObject({ status: 'sent', remaining_amount: 10000 })
  })

  it('an original read with paid_amount NULL still loses to a payment recorded meanwhile', async () => {
    // 7 500 paid between the credit's read of the original and its write.
    const { supabase, state } = books({
      original: { ...ROUND, paid_amount: null },
      beforeOriginalWrite: (original) => {
        if (original.paid_amount === null) Object.assign(original, { status: 'partially_paid', paid_amount: 7500, remaining_amount: 5000 })
      },
    })

    const result = await creditInvoice(ctx(supabase), ORIGINAL_ID, { lines: [{ line_id: 'item-work', quantity: 2 }] })

    expect(result).toMatchObject({ ok: false, code: 'INVOICE_CREDIT_REPAIR_REQUIRED' })
    expect(state.original).toMatchObject({ status: 'partially_paid', paid_amount: 7500, remaining_amount: 5000 })
  })

  it('a payment recorded meanwhile is not overwritten: the credit reports the original for repair', async () => {
    const { supabase, state } = books({ original: ROUND, paymentRaces: 1 })

    const result = await creditInvoice(ctx(supabase), ORIGINAL_ID, { lines: [{ line_id: 'item-work', quantity: 2 }] })

    expect(result).toMatchObject({
      ok: false,
      code: 'INVOICE_CREDIT_REPAIR_REQUIRED',
      failures: [expect.objectContaining({ step: 'original_status' })],
      postedIds: { credit_note_id: CREDIT_ID, original_invoice_id: ORIGINAL_ID, journal_entry_id: 'je-credit' },
    })
    expect(state.original).toMatchObject({ remaining_amount: 12500 })
  })

  it('another partial credit settled between the read and the write: read again, both credit notes count', async () => {
    // A credit of one hour (1 250), issued after this credit read the
    // original, wrote 12 500 - 2 500 - 1 250 before this write landed.
    const other = earlierNote('kr-9', [{ item: 'item-work', quantity: 1, net: 1000, vat: 250 }])
    const harness: { state?: ReturnType<typeof books>['state'] } = {}
    const { supabase, state } = books({
      original: ROUND,
      beforeOriginalWrite: (original) => {
        if (harness.state!.notes.some((note) => note.id === other.id)) return
        harness.state!.notes.push({ ...other })
        Object.assign(original, { remaining_amount: 8750 })
      },
    })
    harness.state = state

    const result = await creditInvoice(ctx(supabase), ORIGINAL_ID, { lines: [{ line_id: 'item-work', quantity: 2 }] })

    expect(result).toMatchObject({ ok: true, creditNoteId: CREDIT_ID, journalEntryId: 'je-credit' })
    // Not the 10 000 this credit read before the other was issued.
    expect(state.original).toMatchObject({ status: 'sent', paid_amount: 0, remaining_amount: 8750 })
  })

  it('dry run: the would-be partial credit note and the original after it, nothing written', async () => {
    const { supabase, calls } = books({ original: ROUND })

    const result = await creditInvoice(ctx(supabase), ORIGINAL_ID, { lines: [{ line_id: 'item-work', quantity: 2 }] }, { dryRun: true })

    expect(result).toMatchObject({
      ok: true,
      dryRun: true,
      preview: {
        invoice_number: 'KR-F-1042-1',
        total: -2500,
        items: [expect.objectContaining({ credited_item_id: 'item-work', quantity: -2, line_total: -2000 })],
        original_credited_in_full: false,
        original_open_amount: 10000,
      },
    })
    expect(calls.some((c) => c.method === 'insert' || c.method === 'update')).toBe(false)
    expect(mocks.createJournalEntry).not.toHaveBeenCalled()
  })
})

describe('a partial credit that stopped is finished by its retry, never credited twice', () => {
  const ROUND = {
    subtotal: 10000,
    subtotal_sek: 10000,
    vat_amount: 2500,
    vat_amount_sek: 2500,
    total: 12500,
    total_sek: 12500,
    remaining_amount: 12500,
    items: [WORK],
  }
  const TWO_HOURS = [{ line_id: 'item-work', quantity: 2 }]

  it('after INVOICE_CREDIT_REPAIR_REQUIRED: the same credit note is settled, no second one or second verifikat', async () => {
    const { supabase, state } = books({ original: ROUND, paymentRaces: 1 })

    const first = await creditInvoice(ctx(supabase), ORIGINAL_ID, { lines: TWO_HOURS })
    expect(first).toMatchObject({ ok: false, code: 'INVOICE_CREDIT_REPAIR_REQUIRED' })
    const second = await creditInvoice(ctx(supabase), ORIGINAL_ID, { lines: TWO_HOURS })

    expect(second).toMatchObject({ ok: true, creditNoteId: CREDIT_ID, journalEntryId: 'je-credit' })
    expect(state.notes).toHaveLength(1)
    expect(mocks.createJournalEntry).toHaveBeenCalledTimes(1)
    expect(state.original).toMatchObject({ status: 'sent', remaining_amount: 10000 })
  })

  it('after INVOICE_CREDIT_ISSUE_INCOMPLETE: the draft kept is issued, with one verifikat', async () => {
    mocks.createJournalEntry.mockRejectedValueOnce(new Error('period busy'))
    const { supabase, state } = books({ original: ROUND })

    const first = await creditInvoice(ctx(supabase), ORIGINAL_ID, { lines: TWO_HOURS })
    expect(first).toMatchObject({ ok: false, code: 'INVOICE_CREDIT_ISSUE_INCOMPLETE' })
    expect(state.notes).toEqual([expect.objectContaining({ id: CREDIT_ID, status: 'draft' })])
    // A draft lowers nothing: the original is as it was.
    expect(state.original).toMatchObject({ remaining_amount: 12500 })

    const second = await creditInvoice(ctx(supabase), ORIGINAL_ID, { lines: TWO_HOURS })

    expect(second).toMatchObject({ ok: true, creditNoteId: CREDIT_ID })
    expect(state.notes).toHaveLength(1)
    expect(state.inserted).toMatchObject({ invoice_number: 'KR-F-1042-1', status: 'sent' })
    expect(state.original).toMatchObject({ remaining_amount: 10000 })
  })

  it('refuses another partial credit while one is unfinished, naming it', async () => {
    const stopped = earlierNote('kr-1', [{ item: 'item-work', quantity: 2, net: 2000, vat: 500 }], 'draft')
    const { supabase, state } = books({ original: ROUND, earlier: [stopped] })

    const result = await creditInvoice(ctx(supabase), ORIGINAL_ID, { lines: [{ line_id: 'item-work', quantity: 3 }] })

    expect(result).toEqual({
      ok: false,
      code: 'INVOICE_CREDIT_PARTIAL_UNFINISHED',
      details: { credit_note_id: 'kr-1', credit_note_number: 'KR-F-1042-1', lines: TWO_HOURS },
    })
    expect(state.inserted).toBeNull()
  })

  it('finishes it after a payment made the original partly paid, and settles it to paid', async () => {
    // KR-1 (2 500) issued with its verifikat, its open amount never written;
    // then 10 000 paid: nothing is left once both count.
    const issued = earlierNote('kr-1', [{ item: 'item-work', quantity: 2, net: 2000, vat: 500 }])
    const { supabase, state } = books({
      original: { ...ROUND, status: 'partially_paid', paid_amount: 10000, remaining_amount: 2500 },
      earlier: [issued],
    })

    const result = await creditInvoice(ctx(supabase), ORIGINAL_ID, { lines: TWO_HOURS })

    expect(result).toMatchObject({ ok: true, creditNoteId: 'kr-1', journalEntryId: 'je-kr-1' })
    expect(mocks.createJournalEntry).not.toHaveBeenCalled()
    expect(state.original).toMatchObject({ status: 'paid', paid_amount: 10000, remaining_amount: 0 })
  })

  it('still refuses a new partial credit of a partly paid invoice', async () => {
    const { supabase } = books({ original: { ...ROUND, status: 'partially_paid', paid_amount: 5000, remaining_amount: 7500 } })

    const result = await creditInvoice(ctx(supabase), ORIGINAL_ID, { lines: TWO_HOURS })

    expect(result).toMatchObject({ ok: false, code: 'INVOICE_CREDIT_NOT_SENT' })
  })
})

describe('two partial credits of the same rows at the same time', () => {
  const ROUND = { subtotal: 10000, subtotal_sek: 10000, vat_amount: 2500, vat_amount_sek: 2500, total: 12500, total_sek: 12500, remaining_amount: 12500, items: [WORK] }
  const nineHours = earlierNote('kr-9', [{ item: 'item-work', quantity: 9, net: 9000, vat: 2250 }], 'draft')

  it('the one that no longer fits removes itself and keeps nothing', async () => {
    const { supabase, state } = books({
      original: ROUND,
      // A concurrent request wrote its 9 hours while this one was writing its 2.
      onHeaderInsert: (notes) => {
        notes.push({ ...nineHours, creation_complete: false, created_at: new Date().toISOString() })
      },
    })

    const result = await creditInvoice(ctx(supabase), ORIGINAL_ID, { lines: [{ line_id: 'item-work', quantity: 2 }] })

    expect(result).toMatchObject({ ok: false, code: 'INVOICE_CREDIT_PARTIAL_CONCURRENT' })
    expect(state.notes.map((note) => note.id)).toEqual(['kr-9'])
    expect(mocks.createJournalEntry).not.toHaveBeenCalled()
  })

  it('one left half-written long ago by a process that stopped does not hold its rows', async () => {
    // Two rows, so the leftover's 9 hours stay under the header cap and only
    // the row count could refuse the 2 hours.
    const more = row('item-more', { sort_order: 1, description: 'Mer arbete' })
    const { supabase, state } = books({
      original: { ...ROUND, subtotal: 20000, subtotal_sek: 20000, vat_amount: 5000, vat_amount_sek: 5000, total: 25000, total_sek: 25000, remaining_amount: 25000, items: [WORK, more] },
      earlier: [{ ...nineHours, creation_complete: false, created_at: '2026-01-05T10:00:00Z' }],
    })

    const result = await creditInvoice(ctx(supabase), ORIGINAL_ID, { lines: [{ line_id: 'item-work', quantity: 2 }] })

    expect(result).toMatchObject({ ok: true, creditNoteId: CREDIT_ID })
    expect(state.original).toMatchObject({ remaining_amount: 22500 })
  })
})

describe('a full credit after a partial one', () => {
  it('is refused: the rest is credited with lines', async () => {
    const first = earlierNote('kr-1', [{ item: 'item-work', quantity: 4, net: 4000, vat: 1000 }])
    const { supabase, state } = books({ earlier: [first] })

    const result = await creditInvoice(ctx(supabase), ORIGINAL_ID, {})

    expect(result).toEqual({ ok: false, code: 'INVOICE_CREDIT_PARTIALLY_CREDITED', details: { credited_amount: 5000 } })
    expect(state.inserted).toBeNull()
  })

  it('creditNoteRefusal keeps reusing a full draft, and lets a partial credit through', () => {
    const base = { status: 'sent' as const, vat_treatment: 'standard_25' as const, total: 12500, invoice_number: 'F-1' }
    const draft = [{ status: 'draft', creation_complete: true, total: -12500 }]
    const partial = [{ status: 'sent', creation_complete: true, total: -2500 }]
    expect(creditNoteRefusal({ ...base, credit_notes: draft })).toBeNull()
    expect(creditNoteRefusal({ ...base, credit_notes: partial })?.code).toBe('INVOICE_CREDIT_PARTIALLY_CREDITED')
    expect(creditNoteRefusal({ ...base, credit_notes: partial }, { partial: true })).toBeNull()
  })
})

describe('4,5 of 53 hours on a paid invoice', () => {
  // 53 h at 1 050 kr and 25 % moms: 55 650 + 13 912,50 = 69 562,50, paid.
  const HOURS = row('item-hours', { quantity: 53, unit_price: 1050, line_total: 55650, vat_amount: 13912.5 })
  const PAID = {
    items: [HOURS],
    subtotal: 55650,
    subtotal_sek: 55650,
    vat_amount: 13912.5,
    vat_amount_sek: 13912.5,
    total: 69562.5,
    total_sek: 69562.5,
    status: 'paid',
    paid_amount: 69562.5,
    remaining_amount: 0,
  }
  const issueBooked = (sek: number) => ({
    'rpc:invoice_issue_receivable_sek': {
      data: [{ invoice_id: ORIGINAL_ID, currency: 'SEK', total: 69562.5, deduction_total: 0, sek, payments: [] }],
    },
  })

  it('booked at its exact total: credits those hours at their exact amounts, and the original stays paid', async () => {
    const { supabase, state } = books({ original: PAID, extra: issueBooked(69562.5) })

    const result = await creditInvoice(ctx(supabase), ORIGINAL_ID, { lines: [{ line_id: 'item-hours', quantity: 4.5 }] })

    expect(result).toMatchObject({ ok: true, creditNoteId: CREDIT_ID, journalEntryId: 'je-credit' })
    // 4,5 x 1 050 = 4 725 and moms 1 181,25: 5 906,25 back to the customer.
    expect(state.inserted).toMatchObject({
      invoice_number: 'KR-F-1042-1',
      subtotal: -4725,
      vat_amount: -1181.25,
      total: -5906.25,
      ore_rounding: false,
    })
    expect(state.insertedItems).toEqual([expect.objectContaining({ credited_item_id: 'item-hours', quantity: -4.5 })])
    expect(entryLines()).toEqual([
      ['3001', 4725, 0],
      ['2611', 1181.25, 0],
      ['1510', 0, 5906.25],
    ])
    expect(state.original).toMatchObject({ status: 'paid', remaining_amount: 0, paid_amount: 69562.5 })
  })

  it.each([
    ['paid', {}, 0],
    // 69 562,50 less 5 906,25.
    ['unpaid', { status: 'sent', paid_amount: 0, remaining_amount: 69562.5 }, 63656.25],
  ])('issued at 69 563 with 0,50 on 3740 and %s: the same exact amounts, and none of the 0,50', async (_label, state_, left) => {
    const { supabase, state } = books({ original: { ...PAID, ...state_ }, extra: issueBooked(69563) })

    const result = await creditInvoice(ctx(supabase), ORIGINAL_ID, { lines: [{ line_id: 'item-hours', quantity: 4.5 }] })

    expect(result).toMatchObject({ ok: true, creditNoteId: CREDIT_ID, journalEntryId: 'je-credit' })
    expect(state.inserted).toMatchObject({ subtotal: -4725, vat_amount: -1181.25, total: -5906.25, ore_rounding: false })
    expect(state.inserted?.credited_ore_rounding ?? null).toBeNull()
    expect(entryLines()).toEqual([
      ['3001', 4725, 0],
      ['2611', 1181.25, 0],
      ['1510', 0, 5906.25],
    ])
    expect(state.original).toMatchObject({ remaining_amount: left })
  })
})

describe('an invoice with öresavrundning, credited in parts', () => {
  // 10 h at 79,98 kr and 25 % moms: 799,80 + 199,95 = 999,75, asked for as
  // 1 000. Its issue verifikat put 1 000 on 1510 and the 0,25, without moms,
  // on 3740.
  const HOURS = row('item-hours', { unit_price: 79.98, line_total: 799.8, vat_amount: 199.95 })
  const ROUNDED = {
    items: [HOURS],
    subtotal: 799.8,
    subtotal_sek: 799.8,
    vat_amount: 199.95,
    vat_amount_sek: 199.95,
    total: 999.75,
    total_sek: 999.75,
    remaining_amount: 999.75,
  }
  // 1 000,40 asked for as 1 000: 300,40 of material and 700 of work.
  const DOWN = {
    items: [
      row('item-material', { quantity: 1, unit_price: 240.32, line_total: 240.32, vat_amount: 60.08 }),
      row('item-work', { sort_order: 1, quantity: 1, unit_price: 560, line_total: 560, vat_amount: 140 }),
    ],
    subtotal: 800.32,
    subtotal_sek: 800.32,
    vat_amount: 200.08,
    vat_amount_sek: 200.08,
    total: 1000.4,
    total_sek: 1000.4,
    remaining_amount: 1000.4,
  }
  const issuedAt = (total: number, sek: number) => ({
    'rpc:invoice_issue_receivable_sek': {
      data: [{ invoice_id: ORIGINAL_ID, currency: 'SEK', total, deduction_total: 0, sek, payments: [] }],
    },
  })
  /** One payment of the invoice whose verifikat put `ore` on 3740 (credit less debit), once `landed` says so. */
  const paidWith = (ore: number, landed = () => true) => ({
    invoice_payments: (calls: { method: string; args: unknown[] }[]) => ({
      // The second read asks whether the verifikat settles another invoice too.
      data: landed() && !calls.some((c) => c.method === 'neq') ? [{ journal_entry_id: 'je-payment' }] : [],
    }),
    'rpc:live_journal_entry': { data: [{ entry_id: 'je-payment' }] },
    journal_entries: (calls: { method: string; args: unknown[] }[]) => ({
      data: calls.some((c) => c.method === 'eq' && c.args[0] === 'id' && c.args[1] === 'je-payment')
        ? { id: 'je-payment', status: 'posted', lines: [{ account_number: '3740', debit_amount: Math.max(0, -ore), credit_amount: Math.max(0, ore) }] }
        : null,
    }),
  })
  // Three hours: 239,94 + 59,99 (59,985) = 299,93. The other seven: 559,86 + 139,96 = 699,82.
  const THREE_HOURS = earlierNote('kr-1', [{ item: 'item-hours', quantity: 3, net: 239.94, vat: 59.99 }])
  const hours = (quantity: number) => [{ line_id: 'item-hours', quantity }]

  /** What the credit note's verifikat adds to each account: debit less credit. */
  function booked(): Record<string, number> {
    const sums: Record<string, number> = {}
    for (const [account, debit, credit] of entryLines() as Array<[string, number, number]>) {
      sums[account] = roundOre((sums[account] ?? 0) + debit - credit)
    }
    expect(roundOre(Object.values(sums).reduce((sum, amount) => sum + amount, 0))).toBe(0)
    return sums
  }

  describe('takesLastOfInvoice: which credit note takes the rounding back', () => {
    const takes = (original: object, credited: number, others: EarlierCreditNote[] = []) =>
      takesLastOfInvoice({ ...ORIGINAL, ...original } as Invoice, credited, others)

    it('not a part of the invoice, but the one that credits the last of it', () => {
      expect(takes(ROUNDED, 299.93)).toBe(false)
      expect(takes(ROUNDED, 699.82, [THREE_HOURS])).toBe(true)
      expect(takes(ROUNDED, 999.75)).toBe(true)
    })

    it('less than a krona left is the last of it: 1 000 credited of 1 000,40 is all the customer owed', () => {
      expect(takes(DOWN, 1000)).toBe(true)
      expect(takes(DOWN, 999.41)).toBe(true)
      expect(takes(DOWN, 999.4)).toBe(false)
    })

    it('once: not while another credit note has it, and again when that one was cancelled', () => {
      const holder = { ...THREE_HOURS, credited_ore_rounding: -0.25 }
      expect(takes(ROUNDED, 699.82, [holder])).toBe(false)
      expect(takes(ROUNDED, 999.75, [{ ...holder, status: 'cancelled' }])).toBe(true)
    })

    it('the one that settles what a part payment left, with hours left to credit', () => {
      expect(takes({ ...ROUNDED, paid_amount: 699.82 }, 299.93)).toBe(true)
      expect(takes({ ...ROUNDED, paid_amount: 800 }, 299.93)).toBe(true)
      expect(takes({ ...ROUNDED, paid_amount: 500 }, 299.93)).toBe(false)
      // Paid in full: that payment settled it.
      expect(takes({ ...ROUNDED, paid_amount: 999.75 }, 299.93)).toBe(false)
    })

    it('never on an invoice of whole kronor or in another currency: there is nothing to take', () => {
      expect(takes({ total: 1000 }, 1000)).toBe(false)
      expect(takes({ ...ROUNDED, currency: 'EUR' }, 999.75)).toBe(false)
    })
  })

  describe('creditedOreRounding: how much, from what the books hold', () => {
    it('all of it, in the sign of the credit note, and null when nothing is held', () => {
      expect(creditedOreRounding(699.82, 0.25)).toBe(-0.25)
      // Rounded down: 0,40 was taken off, so the credit gives 0,40 less back.
      expect(creditedOreRounding(1000.4, -0.4)).toBe(0.4)
      expect(creditedOreRounding(699.82, 0)).toBeNull()
    })

    it('a credit note smaller than the öre leaves them for the next: 0,35 less 0,40 credits nothing', () => {
      expect(creditedOreRounding(0.35, -0.4)).toBeNull()
      expect(creditedOreRounding(0.4, -0.4)).toBeNull()
      expect(creditedOreRounding(0.95, -0.4)).toBe(0.4)
    })
  })

  it('three hours: their exact net and moms, and none of the 0,25', async () => {
    const { supabase, state } = books({ original: ROUNDED, extra: issuedAt(999.75, 1000) })

    const result = await creditInvoice(ctx(supabase), ORIGINAL_ID, { lines: hours(3) })

    expect(result).toMatchObject({ ok: true, creditNoteId: CREDIT_ID })
    expect(state.inserted).toMatchObject({ subtotal: -239.94, vat_amount: -59.99, total: -299.93, ore_rounding: false })
    expect(state.inserted?.credited_ore_rounding ?? null).toBeNull()
    expect(getDisplayTotal(state.inserted as never, { ore_rounding: true })).toMatchObject({ displayed: -299.93, applies: false })
    expect(booked()).toEqual({ '3001': 239.94, '2611': 59.99, '1510': -299.93 })
    // 999,75 - 299,93: the customer's 0,25 is with the 1510 of the invoice, not in its rows.
    expect(state.original).toMatchObject({ status: 'sent', remaining_amount: 699.82 })
  })

  it('the last seven hours: their exact net and moms, and the 0,25 as a row of its own', async () => {
    const { supabase, state } = books({
      original: { ...ROUNDED, remaining_amount: 699.82 },
      earlier: [THREE_HOURS],
      extra: issuedAt(999.75, 1000),
    })

    const result = await creditInvoice(ctx(supabase), ORIGINAL_ID, { lines: hours(7) })

    expect(result).toMatchObject({ ok: true, creditNoteId: CREDIT_ID })
    expect(state.inserted).toMatchObject({
      subtotal: -559.86,
      vat_amount: -139.96,
      total: -699.82,
      ore_rounding: false,
      credited_ore_rounding: -0.25,
    })
    // The document: Öresavrundning -0,25, Att kreditera -700,07. 299,93 + 700,07 = 1 000.
    expect(getDisplayTotal(state.inserted as never, { ore_rounding: false })).toEqual({ displayed: -700.07, roundingDelta: -0.25, applies: true })
    // 1510: 1 000 - 299,93 - 700,07 = 0. 3740: 0,25 - 0,25 = 0.
    expect(booked()).toEqual({ '3001': 559.86, '2611': 139.96, '3740': 0.25, '1510': -700.07 })
    expect(state.original).toMatchObject({ status: 'credited', remaining_amount: 0 })
  })

  it('all ten hours in one: what a full credit takes back', async () => {
    const { supabase, state } = books({ original: ROUNDED, extra: issuedAt(999.75, 1000) })

    await creditInvoice(ctx(supabase), ORIGINAL_ID, { lines: hours(10) })

    expect(state.inserted).toMatchObject({ total: -999.75, credited_ore_rounding: -0.25 })
    expect(booked()).toEqual({ '3001': 799.8, '2611': 199.95, '3740': 0.25, '1510': -1000 })
    expect(state.original).toMatchObject({ status: 'credited', remaining_amount: 0 })
  })

  it('rounded down, the last credit of whole kronor: 700 credited is 699,60 off 1510', async () => {
    const material = earlierNote('kr-1', [{ item: 'item-material', quantity: 1, net: 240.32, vat: 60.08 }])
    const { supabase, state } = books({
      original: { ...DOWN, remaining_amount: 700 },
      earlier: [material],
      extra: issuedAt(1000.4, 1000),
    })

    await creditInvoice(ctx(supabase), ORIGINAL_ID, { lines: [{ line_id: 'item-work', quantity: 1 }] })

    expect(state.inserted).toMatchObject({ total: -700, credited_ore_rounding: 0.4 })
    expect(getDisplayTotal(state.inserted as never, null)).toEqual({ displayed: -699.6, roundingDelta: 0.4, applies: true })
    // 1510: 1 000 - 300,40 - 699,60 = 0. 3740: -0,40 + 0,40 = 0.
    expect(booked()).toEqual({ '3001': 560, '2611': 140, '3740': -0.4, '1510': -699.6 })
  })

  it('an invoice issued at its exact total before the rounding was booked: nothing on 3740, and nothing on the document', async () => {
    const { supabase, state } = books({
      original: { ...ROUNDED, remaining_amount: 699.82 },
      earlier: [THREE_HOURS],
      extra: { ...issuedAt(999.75, 999.75), invoice_payments: { data: [] } },
    })

    await creditInvoice(ctx(supabase), ORIGINAL_ID, { lines: hours(7) })

    expect(state.inserted).toMatchObject({ total: -699.82 })
    expect(state.inserted?.credited_ore_rounding ?? null).toBeNull()
    // 1510: 999,75 - 299,93 - 699,82 = 0.
    expect(booked()).toEqual({ '3001': 559.86, '2611': 139.96, '1510': -699.82 })
  })

  it.each([
    // The rest paid to the öre, as the QR code asks: 1510 gave up 700,07 and 3740 the 0,25.
    ['699,82', -0.25, { credited: null, ore: {}, receivable: -699.82 }],
    // In whole kronor: 0,07 of the 0,25 went back.
    ['700', -0.07, { credited: -0.18, ore: { '3740': 0.18 }, receivable: -700 }],
    // 1 000 less the credit note's 299,93: all of it is still there.
    ['700,07', 0, { credited: -0.25, ore: { '3740': 0.25 }, receivable: -700.07 }],
  ])('the last credit after the rest was paid with %s: it takes back what that payment left', async (_paid, ore, expected) => {
    const { supabase, state } = books({
      original: { ...ROUNDED, status: 'paid', paid_amount: 699.82, remaining_amount: 0 },
      earlier: [THREE_HOURS],
      extra: { ...issuedAt(999.75, 1000), ...paidWith(ore) },
    })

    await creditInvoice(ctx(supabase), ORIGINAL_ID, { lines: hours(7) })

    expect(state.inserted).toMatchObject({ subtotal: -559.86, vat_amount: -139.96, total: -699.82 })
    expect(state.inserted?.credited_ore_rounding).toBe(expected.credited)
    // What the customer paid is what 1510 now owes them.
    expect(booked()).toEqual({ '3001': 559.86, '2611': 139.96, ...expected.ore, '1510': expected.receivable })
  })

  it('a draft of the last credit that lay unsent while the payment was reversed: it takes the 0,25 after all', async () => {
    let paid = true
    const { supabase, state } = books({
      original: { ...ROUNDED, status: 'paid', paid_amount: 699.82, remaining_amount: 0 },
      earlier: [THREE_HOURS],
      extra: { ...issuedAt(999.75, 1000), ...paidWith(-0.25, () => paid) },
    })
    await draftPartialCredit(ctx(supabase), ORIGINAL_ID, { lines: hours(7) })
    expect(state.inserted).toMatchObject({ status: 'draft', total: -699.82 })
    expect(state.inserted?.credited_ore_rounding ?? null).toBeNull()

    paid = false
    Object.assign(state.original, { status: 'sent', paid_amount: 0, remaining_amount: 699.82 })
    const result = await creditInvoice(ctx(supabase), ORIGINAL_ID, { lines: hours(7) })

    expect(result).toMatchObject({ ok: true, creditNoteId: CREDIT_ID })
    // The document and the verifikat: the 700,07 1510 carries again.
    expect(state.inserted).toMatchObject({ status: 'sent', total: -699.82, credited_ore_rounding: -0.25 })
    expect(booked()).toEqual({ '3001': 559.86, '2611': 139.96, '3740': 0.25, '1510': -700.07 })
  })

  it('a draft of three hours that lay unsent while 699,82 was paid: it settles the rest and takes the 0,25', async () => {
    const { supabase, state } = books({ original: ROUNDED, extra: issuedAt(999.75, 1000) })
    await draftPartialCredit(ctx(supabase), ORIGINAL_ID, { lines: hours(3) })
    expect(state.inserted).toMatchObject({ status: 'draft', total: -299.93 })
    expect(state.inserted?.credited_ore_rounding ?? null).toBeNull()

    // A part payment takes its own kronor off 1510: 300,18 is left there, for the 299,93 owed.
    Object.assign(state.original, { status: 'partially_paid', paid_amount: 699.82, remaining_amount: 299.93 })
    const shown = await creditInvoice(ctx(supabase), ORIGINAL_ID, { lines: hours(3) }, { dryRun: true })
    expect(shown).toMatchObject({
      ok: true,
      preview: { finishes_credit_note_id: CREDIT_ID, total: -299.93, credited_ore_rounding: -0.25 },
    })
    expect(state.inserted).toMatchObject({ status: 'draft' })
    expect(state.inserted?.credited_ore_rounding ?? null).toBeNull()

    const result = await creditInvoice(ctx(supabase), ORIGINAL_ID, { lines: hours(3) })

    expect(result).toMatchObject({ ok: true, creditNoteId: CREDIT_ID })
    expect(state.inserted).toMatchObject({ status: 'sent', total: -299.93, credited_ore_rounding: -0.25 })
    expect(booked()).toEqual({ '3001': 239.94, '2611': 59.99, '3740': 0.25, '1510': -300.18 })
  })

  it('all of it in one after the exact 999,75 was paid: neither the document nor the verifikat takes the 0,25 again', async () => {
    const { supabase, state } = books({
      original: { ...ROUNDED, status: 'paid', paid_amount: 999.75, remaining_amount: 0 },
      extra: { ...issuedAt(999.75, 1000), ...paidWith(-0.25) },
    })

    await creditInvoice(ctx(supabase), ORIGINAL_ID, { lines: hours(10) })

    expect(state.inserted?.credited_ore_rounding ?? null).toBeNull()
    expect(getDisplayTotal(state.inserted as never, { ore_rounding: true })).toMatchObject({ displayed: -999.75, applies: false })
    expect(booked()).toEqual({ '3001': 799.8, '2611': 199.95, '1510': -999.75 })
  })

  it('rounded down, rows smaller than the öre: the next credit note that can take them does', async () => {
    // 999,10 + 0,35 + 0,95 = 1 000,40 without moms, asked for as 1 000.
    const small = (id: string, amount: number, sort_order: number) =>
      row(id, { sort_order, quantity: 1, unit_price: amount, line_total: amount, vat_rate: 0, vat_amount: 0 })
    const items = [small('item-a', 999.1, 0), small('item-b', 0.35, 1), small('item-c', 0.95, 2)]
    const original = {
      items, subtotal: 1000.4, subtotal_sek: 1000.4, vat_amount: 0, vat_amount_sek: 0, total: 1000.4, total_sek: 1000.4, vat_treatment: 'exempt', vat_rate: 0,
    }
    const first = earlierNote('kr-1', [{ item: 'item-a', quantity: 1, net: 999.1, vat: 0 }])
    const second = books({ original: { ...original, remaining_amount: 1.3 }, earlier: [first], extra: issuedAt(1000.4, 1000) })
    await creditInvoice(ctx(second.supabase), ORIGINAL_ID, { lines: [{ line_id: 'item-b', quantity: 1 }] })
    expect(second.state.inserted).toMatchObject({ total: -0.35 })
    expect(second.state.inserted?.credited_ore_rounding ?? null).toBeNull()
    expect(booked()).toMatchObject({ '1510': -0.35 })

    mocks.createJournalEntry.mockClear()
    const third = books({
      original: { ...original, remaining_amount: 0.95 },
      earlier: [first, earlierNote('kr-2', [{ item: 'item-b', quantity: 1, net: 0.35, vat: 0 }])],
      extra: issuedAt(1000.4, 1000),
    })
    await creditInvoice(ctx(third.supabase), ORIGINAL_ID, { lines: [{ line_id: 'item-c', quantity: 1 }] })
    expect(third.state.inserted).toMatchObject({ total: -0.95, credited_ore_rounding: 0.4 })
    // 1510: 1 000 - 999,10 - 0,35 - 0,55 = 0. 3740: -0,40 + 0,40 = 0.
    expect(booked()).toMatchObject({ '3740': -0.4, '1510': -0.55 })
  })

  it('three VAT rates: the moms of each part is that of its own rows, and the parts are the invoice', async () => {
    // 25 %: 10 x 79,98 = 799,80 + 199,95. 12 %: 3 x 33,33 = 99,99 + 12,00
    // (11,9988). 6 %: 7 x 14,99 = 104,93 + 6,30 (6,2958). 1 004,72 + 218,25 =
    // 1 222,97, asked for as 1 223.
    const mixed = {
      items: [
        HOURS,
        row('item-12', { sort_order: 1, quantity: 3, unit_price: 33.33, line_total: 99.99, vat_rate: 12, vat_amount: 12 }),
        row('item-6', { sort_order: 2, quantity: 7, unit_price: 14.99, line_total: 104.93, vat_rate: 6, vat_amount: 6.3 }),
      ],
      subtotal: 1004.72,
      subtotal_sek: 1004.72,
      vat_amount: 218.25,
      vat_amount_sek: 218.25,
      total: 1222.97,
      total_sek: 1222.97,
      vat_rate: null,
    }
    // 4 x 79,98 = 319,92 + 79,98. 33,33 + 4,00 (3,9996). 2 x 14,99 = 29,98 + 1,80 (1,7988).
    const first = books({ original: { ...mixed, remaining_amount: 1222.97 }, extra: issuedAt(1222.97, 1223) })
    await creditInvoice(ctx(first.supabase), ORIGINAL_ID, {
      lines: [...hours(4), { line_id: 'item-12', quantity: 1 }, { line_id: 'item-6', quantity: 2 }],
    })
    expect(first.state.inserted).toMatchObject({ subtotal: -383.23, vat_amount: -85.78, total: -469.01 })
    expect(booked()).toEqual({ '3001': 319.92, '2611': 79.98, '3002': 33.33, '2621': 4, '3003': 29.98, '2631': 1.8, '1510': -469.01 })

    mocks.createJournalEntry.mockClear()
    const rest = books({
      original: { ...mixed, remaining_amount: 753.96 },
      earlier: [
        earlierNote('kr-1', [
          { item: 'item-hours', quantity: 4, net: 319.92, vat: 79.98 },
          { item: 'item-12', quantity: 1, net: 33.33, vat: 4 },
          { item: 'item-6', quantity: 2, net: 29.98, vat: 1.8 },
        ]),
      ],
      extra: issuedAt(1222.97, 1223),
    })
    await creditInvoice(ctx(rest.supabase), ORIGINAL_ID, {
      lines: [...hours(6), { line_id: 'item-12', quantity: 2 }, { line_id: 'item-6', quantity: 5 }],
    })
    // What is left of each row to the öre: 199,95 - 79,98, 12,00 - 4,00, 6,30 - 1,80.
    expect(rest.state.inserted).toMatchObject({ subtotal: -621.49, vat_amount: -132.47, total: -753.96, credited_ore_rounding: -0.03 })
    // 1510: 1 223 - 469,01 - 753,99 = 0.
    expect(booked()).toEqual({
      '3001': 479.88, '2611': 119.97, '3002': 66.66, '2621': 8, '3003': 74.95, '2631': 4.5, '3740': 0.03, '1510': -753.99,
    })
  })

  it('two at the same moment: the one the database refuses the rounding credits its exact amounts', async () => {
    const { supabase, state } = books({
      original: { ...ROUNDED, remaining_amount: 699.82 },
      earlier: [THREE_HOURS],
      extra: issuedAt(999.75, 1000),
      oreTaken: true,
    })

    const result = await creditInvoice(ctx(supabase), ORIGINAL_ID, { lines: hours(7) })

    expect(result).toMatchObject({ ok: true, creditNoteId: CREDIT_ID })
    expect(state.inserted).toMatchObject({ creation_complete: true, total: -699.82 })
    expect(state.inserted?.credited_ore_rounding ?? null).toBeNull()
    expect(booked()).toEqual({ '3001': 559.86, '2611': 139.96, '1510': -699.82 })
  })

  it('an invoice of whole kronor is credited as before, the last part too', async () => {
    const { supabase, state } = books({
      original: { items: [WORK], subtotal: 10000, subtotal_sek: 10000, vat_amount: 2500, vat_amount_sek: 2500, total: 12500, total_sek: 12500, remaining_amount: 7500 },
      earlier: [earlierNote('kr-1', [{ item: 'item-work', quantity: 4, net: 4000, vat: 1000 }])],
    })

    await creditInvoice(ctx(supabase), ORIGINAL_ID, { lines: [{ line_id: 'item-work', quantity: 6 }] })

    expect(state.inserted).toMatchObject({ total: -7500, ore_rounding: false })
    expect(state.inserted?.credited_ore_rounding ?? null).toBeNull()
    expect(booked()).toEqual({ '3001': 6000, '2611': 1500, '1510': -7500 })
  })

  it('the dry run shows the rounding the last credit takes back, and writes nothing', async () => {
    const { supabase, state } = books({
      original: { ...ROUNDED, remaining_amount: 699.82 },
      earlier: [THREE_HOURS],
      extra: issuedAt(999.75, 1000),
    })

    const last = await creditInvoice(ctx(supabase), ORIGINAL_ID, { lines: hours(7) }, { dryRun: true })
    expect(last).toMatchObject({
      ok: true,
      dryRun: true,
      preview: { total: -699.82, credited_ore_rounding: -0.25, original_credited_in_full: true, original_open_amount: 0 },
    })
    const part = await creditInvoice(ctx(supabase), ORIGINAL_ID, { lines: hours(2) }, { dryRun: true })
    expect(part).toMatchObject({ ok: true, preview: { original_credited_in_full: false } })
    expect((part as { preview: object }).preview).not.toHaveProperty('credited_ore_rounding')
    expect(state.inserted).toBeNull()
  })
})

describe('an invoice with öresavrundning, credited whole', () => {
  // 550 + 137,50 = 687,50, asked for as 688, or to the öre with the rounding off.
  const PARTS_687 = row('item-parts', { quantity: 1, unit_price: 550, line_total: 550, vat_amount: 137.5 })
  const invoiced = {
    items: [PARTS_687],
    subtotal: 550,
    subtotal_sek: 550,
    vat_amount: 137.5,
    vat_amount_sek: 137.5,
    total: 687.5,
    total_sek: 687.5,
    status: 'paid',
    paid_amount: 687.5,
    remaining_amount: 0,
  }
  type Lines = Array<[account: string, amount: number]>
  /** What a payment that clears `issued` off 1510 books, with `ore` on 3740 (credit less debit). */
  const cleared = (issued: number, ore: number): Lines => [['1930', roundOre(issued + ore)], ['1510', -issued], ['3740', -ore]]
  /**
   * Its issue verifikat put `issued` on 1510. Its payments: the 3740 row of the
   * one that cleared it, the rows of each (debit above zero), or none.
   */
  const ledger = (issued: number, paidWith: number | null | Array<{ amount: number; lines: Lines; shared?: number | number[] }>) => {
    const payments =
      paidWith === null ? [] : typeof paidWith === 'number' ? [{ amount: 687.5, lines: cleared(issued, paidWith) }] : paidWith
    const rows = payments.map((payment, i) => ({ id: `p${i}`, invoice_id: ORIGINAL_ID, amount: payment.amount, currency: 'SEK', journal_entry_id: `je-payment-${i}`, invoice: { invoice_number: 'F-1042' } }))
    const others = payments.flatMap(({ shared }, i) =>
      [shared ?? []].flat().map((amount, j) => ({ id: `o${i}-${j}`, invoice_id: `another-invoice-${j}`, amount, currency: 'SEK', journal_entry_id: `je-payment-${i}` })),
    )
    return {
    'rpc:invoice_issue_receivable_sek': {
      data: [{ invoice_id: ORIGINAL_ID, currency: 'SEK', total: 687.5, deduction_total: 0, sek: issued, payments: [] }],
    },
    invoice_payments: (calls: { method: string; args: unknown[] }[]) => {
      // Those of the invoice, the others on their verifikat, or every one on them.
      if (calls.some((c) => c.method === 'neq')) return { data: others }
      return { data: calls.some((c) => c.method === 'in') ? [...rows, ...others] : rows }
    },
    'rpc:live_journal_entry': (calls: { method: string; args: unknown[] }[]) => ({
      data: [{ entry_id: (calls.flatMap((c) => c.args).find((arg) => !!arg && typeof arg === 'object' && 'p_entry_id' in arg) as { p_entry_id: string }).p_entry_id }],
    }),
    journal_entries: (calls: { method: string; args: unknown[] }[]) => {
      const id = calls.find((c) => c.method === 'eq' && c.args[0] === 'id')?.args[1]
      const at = rows.findIndex((payment) => payment.journal_entry_id === id)
      if (at < 0) return { data: null }
      const lines = payments[at]!.lines.map(([account_number, amount], sort_order) => ({
        account_number,
        debit_amount: Math.max(0, amount),
        credit_amount: Math.max(0, -amount),
        line_description: account_number === '1510' ? 'Betalning faktura F-1042' : '',
        sort_order,
      }))
      return { data: { id, status: 'posted', lines } }
    },
    }
  }
  const receivable = () => entryLines().find(([account]) => account === '1510')

  it.each([
    ['asked for 688 and paid with it', true, 688, 0, -0.5],
    // The payment took the 0,50 back off 3740, so none is left for the credit note.
    ['asked for 688 and paid with the exact 687,50', true, 688, -0.5, 0],
    // Nothing was rounded at issue: the 0,50 came with the payment.
    ['asked for 687,50 and paid with 688', false, 687.5, 0.5, -0.5],
    ['asked for 687,50 and paid with it', false, 687.5, 0, 0],
  ])('%s: the document and the verifikat give back what was paid', async (_label, rounding, issuedAt, ore, credited) => {
    const { supabase, state } = books({ original: { ...invoiced, ore_rounding: rounding }, extra: ledger(issuedAt, ore) })

    const shown = await creditInvoice(ctx(supabase), ORIGINAL_ID, {}, { dryRun: true })
    expect(shown).toMatchObject({ ok: true, preview: { total: -687.5, credited_ore_rounding: credited } })
    expect(state.inserted).toBeNull()

    const result = await creditInvoice(ctx(supabase), ORIGINAL_ID, {})

    expect(result).toMatchObject({ ok: true, creditNoteId: CREDIT_ID })
    expect(state.inserted).toMatchObject({ subtotal: -550, vat_amount: -137.5, total: -687.5, credited_ore_rounding: credited })
    const paid = roundOre(687.5 - credited)
    // Whatever the company's setting says today.
    for (const ore_rounding of [true, false]) {
      expect(getDisplayTotal(state.inserted as never, { ore_rounding }).displayed).toBe(-paid)
    }
    expect(receivable()).toEqual(['1510', 0, paid])
  })

  it('687 paid of 687,50, and the 0,50 written off by itself: 687 goes back', async () => {
    const payments = [
      { amount: 687, lines: [['1930', 687], ['1510', -687]] as Lines },
      { amount: 0.5, lines: [['3740', 0.5], ['1510', -0.5]] as Lines },
    ]
    const { supabase, state } = books({ original: { ...invoiced, ore_rounding: false }, extra: ledger(687.5, payments) })

    await creditInvoice(ctx(supabase), ORIGINAL_ID, {})

    expect(state.inserted).toMatchObject({ total: -687.5, credited_ore_rounding: 0.5 })
    expect(receivable()).toEqual(['1510', 0, 687])
  })

  // 3740 holds something else beside the rounding, or the payment does not say
  // what the customer paid: the 688 the invoice asked for, as before.
  it.each([
    ['300 in a deposit with another invoice, then 388 alone: the 0,50 booked twice', [
      { amount: 300, lines: [['1930', 800], ['1510', -300], ['1510', -500]] as Lines, shared: 500 },
      { amount: 387.5, lines: [['1930', 388], ['1510', -387.5], ['3740', -0.5]] as Lines },
    ]],
    ['a provider kept 15 of the 688: the fee takes the 0,50', [
      { amount: 687.5, lines: [['1930', 673], ['6570', 14.5], ['3740', 0.5], ['1510', -688]] as Lines },
    ]],
    ['689 paid, and the 1,50 over kept on 3740', [
      { amount: 687.5, lines: [['1930', 689], ['3740', 0.5], ['1510', -688], ['3740', -1.5]] as Lines },
    ]],
    ['689,20 paid, and the 1,70 over kept on 3740', [
      { amount: 687.5, lines: [['1930', 689.2], ['3740', 0.5], ['1510', -688], ['3740', -1.7]] as Lines },
    ]],
    ['988 for this one, 100,25 and 200,25: all in whole kronor, or all to the öre', [
      {
        amount: 687.5,
        lines: [['1930', 988], ['1510', -688], ['3740', 0.5], ['1510', -100], ['3740', -0.25], ['1510', -200], ['3740', -0.25]] as Lines,
        shared: [100.25, 200.25],
      },
    ]],
    ['a deposit of 688 and the exact 312,60: one in whole kronor, the other to the öre', [
      { amount: 687.5, lines: [['1930', 1000.6], ['1510', -688], ['3740', 0.5], ['1510', -313], ['3740', -0.1]] as Lines, shared: 312.6 },
    ]],
    ['a fee on a balance account took the 0,50', [
      { amount: 687.5, lines: [['1930', 673], ['2990', 14.5], ['3740', 0.5], ['1510', -688]] as Lines },
    ]],
    ['paid before Accounted: no payment to read', null],
    ['payments that are not the whole of it', [{ amount: 600, lines: [['1930', 600], ['1510', -600]] as Lines }]],
  ])('%s: the mirror of the invoice', async (_label, payments) => {
    const { supabase, state } = books({ original: { ...invoiced, ore_rounding: true }, extra: ledger(688, payments) })

    const shown = await creditInvoice(ctx(supabase), ORIGINAL_ID, {}, { dryRun: true })
    expect(shown).toMatchObject({ ok: true })
    expect((shown as { preview: Record<string, unknown> }).preview).not.toHaveProperty('credited_ore_rounding')

    await creditInvoice(ctx(supabase), ORIGINAL_ID, {})
    expect(state.inserted?.credited_ore_rounding ?? null).toBeNull()
    expect(getDisplayTotal(state.inserted as never, { ore_rounding: false }).displayed).toBe(-688)
    expect(receivable()).toEqual(['1510', 0, 688])
  })

  it.each([
    ['unpaid', { status: 'sent', paid_amount: 0, remaining_amount: 687.5 }, 688, null],
    ['overdue', { status: 'overdue', paid_amount: 0, remaining_amount: 687.5 }, 688, null],
  ])('%s: the mirror of the invoice, with no figure of its own', async (_label, state_, issuedAt, ore) => {
    const { supabase, state } = books({ original: { ...invoiced, ...state_ }, extra: ledger(issuedAt, ore) })

    await creditInvoice(ctx(supabase), ORIGINAL_ID, {})

    expect(state.inserted?.credited_ore_rounding ?? null).toBeNull()
    expect(getDisplayTotal(state.inserted as never, { ore_rounding: false }).displayed).toBe(-688)
    expect(receivable()).toEqual(['1510', 0, 688])
  })

  it('the payment reversed while the draft lay unsent, and paid again: the draft follows the books', async () => {
    let ore: number | null = -0.5
    const { supabase, state } = books({
      original: invoiced,
      extra: {
        ...ledger(688, -0.5),
        invoice_payments: (calls: { method: string; args: unknown[] }[]) => ledger(688, ore).invoice_payments(calls),
      },
    })
    const original = () => ({ ...ORIGINAL, ...state.original }) as unknown as Invoice & { items: InvoiceItem[] }
    const draft = () => createCreditNoteDraft(supabase as never, COMPANY_ID, USER_ID, original(), {}, log)

    expect(await draft()).toMatchObject({ ok: true, outcome: 'created', creditNote: { credited_ore_rounding: 0 } })
    expect(state.inserted).toMatchObject({ status: 'draft', credited_ore_rounding: 0 })

    ore = null
    Object.assign(state.original, { status: 'sent', paid_amount: 0, remaining_amount: 687.5 })
    expect(await draft()).toMatchObject({ ok: true, outcome: 'existing', creditNote: { credited_ore_rounding: null } })
    expect(state.inserted).toMatchObject({ status: 'draft', credited_ore_rounding: null })
  })

  it('books that cannot be read: refused, and nothing is credited', async () => {
    const { supabase, state } = books({
      original: invoiced,
      extra: { ...ledger(688, 0), invoice_payments: { data: null, error: { code: '57014', message: 'timeout' } } },
    })

    expect(await creditInvoice(ctx(supabase), ORIGINAL_ID, {}, { dryRun: true })).toMatchObject({ ok: false, code: 'UNKNOWN_ERROR' })
    expect(await creditInvoice(ctx(supabase), ORIGINAL_ID, {})).toMatchObject({ ok: false, code: 'UNKNOWN_ERROR' })
    expect(mocks.createJournalEntry).not.toHaveBeenCalled()
    expect(state.original).toMatchObject({ status: 'paid' })
    // No draft is left either.
    expect(state.inserted).toBeNull()
  })

  it('the preview on the credit page prints the same', async () => {
    const preview = async (original: object, extra: object) => {
      const { supabase } = books({ original: { ...invoiced, ...original }, extra: { customers: { data: { id: 'customer-1', name: 'Kund' } }, ...extra } })
      const result = await buildInvoicePreviewDraft({
        supabase: supabase as never,
        companyId: COMPANY_ID,
        userId: USER_ID,
        input: { credited_invoice_id: ORIGINAL_ID, notes: 'Fel pris' } as never,
      })
      if (!result.ok) throw new Error(JSON.stringify(result))
      return getDisplayTotal(result.draft.invoice as never, { ore_rounding: true }).displayed
    }
    expect(await preview({ ore_rounding: true }, ledger(688, -0.5))).toBe(-687.5)
    expect(await preview({ ore_rounding: false }, ledger(687.5, 0.5))).toBe(-688)
    // Unpaid: as the invoice prints, whatever the company's setting says today.
    const unpaid = { status: 'sent', paid_amount: 0, remaining_amount: 687.5 }
    expect(await preview({ ...unpaid, ore_rounding: true }, ledger(688, null))).toBe(-688)
    expect(await preview({ ...unpaid, ore_rounding: false }, ledger(687.5, null))).toBe(-687.5)
  })
})

describe('what each row has left to credit', () => {
  it('is its quantity less what the counted credit notes linked to it took', () => {
    const notes = [
      earlierNote('kr-1', [{ item: 'item-work', quantity: 2.5, net: 2500, vat: 625 }]),
      earlierNote('kr-2', [
        { item: 'item-work', quantity: 1, net: 1000, vat: 250 },
        { item: 'item-parts', quantity: 3, net: 99.99, vat: 25 },
      ]),
    ]
    const credited = creditedByRow(notes)
    expect(credited.get('item-work')).toEqual({ quantity: 3.5, net: 3500, vat: 875 })
    expect(quantityLeftToCredit(WORK, credited)).toBe(6.5)
    expect(quantityLeftToCredit(PARTS, credited)).toBe(0)
    expect(quantityLeftToCredit(WORK, creditedByRow([]))).toBe(10)
  })

  it('on a row stored with more than six decimals, the quantity left as shown is the whole row', () => {
    // 1,2345678 h at 30 000: 37 037,03 + 9 259,26. The page shows 1,234568.
    const long = row('item-long', { quantity: 1.2345678, unit_price: 30000, line_total: 37037.03, vat_amount: 9259.26 })
    const original = { ...ORIGINAL, items: [WORK, long] }
    const shown = quantityLeftToCredit(long, creditedByRow([]))
    expect(shown).toBe(1.234568)
    expect(sameQuantity(shown, 1.2345678)).toBe(true)
    expect(sameQuantity(1.234567, 1.2345678)).toBe(false)
    expect(planPartialCredit(original, [{ line_id: 'item-long', quantity: shown }], [])).toMatchObject({
      ok: true,
      subtotal: 37037.03,
      vatAmount: 9259.26,
    })
    expect(
      planPartialCredit(original, [{ line_id: 'item-work', quantity: 2 }, { line_id: 'item-long', quantity: shown }], []),
    ).toMatchObject({ ok: true, subtotal: 39037.03, vatAmount: 9759.26 })
    expect(planPartialCredit(original, [{ line_id: 'item-long', quantity: 1.234569 }], [])).toEqual({
      ok: false,
      code: 'INVOICE_CREDIT_QUANTITY_EXCEEDS_REMAINING',
      details: { line_id: 'item-long', requested: 1.234569, remaining: 1.234568 },
    })
    expect(planPartialCredit(original, [{ line_id: 'item-long', quantity: 1.2 }], [])).toMatchObject({ ok: true, subtotal: 36000 })
  })

  it('a credit note without row links (a full credit) leaves nothing to credit by row', () => {
    const full = { id: 'kr-full', status: 'sent', items: [{ credited_item_id: null, quantity: -10, line_total: -10000, vat_amount: -2500, line_type: 'product' }] }
    expect(hasUnlinkedCreditNote([full] as never)).toBe(true)
    expect(hasUnlinkedCreditNote([earlierNote('kr-1', [{ item: 'item-work', quantity: 1, net: 1000, vat: 250 }])])).toBe(false)
  })
})

describe('draftPartialCredit: the credit page writes the draft, its send issues it', () => {
  const ROUND = {
    subtotal: 10000,
    subtotal_sek: 10000,
    vat_amount: 2500,
    vat_amount_sek: 2500,
    total: 12500,
    total_sek: 12500,
    remaining_amount: 12500,
    items: [WORK],
  }
  const TWO_HOURS = [{ line_id: 'item-work', quantity: 2 }]

  it('writes the partial credit note as a draft and books nothing', async () => {
    const { supabase, state } = books({ original: ROUND })

    const result = await draftPartialCredit(ctx(supabase), ORIGINAL_ID, { reason: 'Två timmar', lines: TWO_HOURS })

    expect(result).toMatchObject({ ok: true, creditNote: { id: CREDIT_ID, invoice_number: 'KR-F-1042-1', total: -2500 } })
    expect(state.notes).toEqual([expect.objectContaining({ id: CREDIT_ID, status: 'draft' })])
    expect(state.insertedItems).toEqual([expect.objectContaining({ credited_item_id: 'item-work', quantity: -2 })])
    // Not issued: no verifikat, and the original is as it was.
    expect(mocks.createJournalEntry).not.toHaveBeenCalled()
    expect(state.original).toMatchObject({ status: 'sent', remaining_amount: 12500 })
  })

  it('the same rows again answer the draft that was never sent, and write nothing new', async () => {
    const unsent = earlierNote('kr-1', [{ item: 'item-work', quantity: 2, net: 2000, vat: 500 }], 'draft')
    const { supabase, state } = books({ original: ROUND, earlier: [unsent] })

    const result = await draftPartialCredit(ctx(supabase), ORIGINAL_ID, { lines: TWO_HOURS })

    expect(result).toMatchObject({ ok: true, creditNote: { id: 'kr-1', status: 'draft' } })
    expect(state.inserted).toBeNull()
    expect(mocks.createJournalEntry).not.toHaveBeenCalled()
  })

  it('answers the same refusals as the one-call credit, before anything is written', async () => {
    const { supabase, state } = books({ original: { ...ROUND, currency: 'EUR', exchange_rate: 11.2 } })

    const result = await draftPartialCredit(ctx(supabase), ORIGINAL_ID, { lines: TWO_HOURS })

    expect(result).toEqual({ ok: false, code: 'INVOICE_CREDIT_PARTIAL_NOT_SUPPORTED', details: { reason: 'foreign_currency' } })
    expect(state.inserted).toBeNull()
  })

  it('takes no empty list of rows: that is the whole invoice, another door', async () => {
    const { supabase, state } = books({ original: ROUND })
    expect(await draftPartialCredit(ctx(supabase), ORIGINAL_ID, { lines: [] })).toEqual({ ok: false, code: 'VALIDATION_ERROR' })
    expect(state.inserted).toBeNull()
  })
})
