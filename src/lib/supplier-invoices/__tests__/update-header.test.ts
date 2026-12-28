/**
 * updateSupplierInvoiceHeader: the one rule behind the dashboard PUT, the v1
 * PATCH and gnubok_update_supplier_invoice (crm#1848). The doors' own
 * envelopes are tested with the routes and the tool; this file pins the rule:
 * header fields only, an unsettled invoice only, never a field the posted
 * registration verifikat carries, and never a journal table.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase, type TableMockResolver } from '@/tests/helpers'
import type { OperationContext } from '@/lib/operations/types'
import { anchorSupplierInvoiceDocument } from '@/lib/core/documents/supplier-invoice-underlag'
import { rejectSupersededInboxConversions } from '@/lib/pending-operations/supersede'
import { PAYMENT_DAY_NOT_MOVED_WARNING, updateSupplierInvoiceHeader } from '../update-header'

// What follows an attached underlag, pinned by call: the anchoring and the
// staged-conversion sweep have their own tests.
vi.mock('@/lib/core/documents/supplier-invoice-underlag', () => ({
  anchorSupplierInvoiceDocument: vi.fn(async () => null),
}))
vi.mock('@/lib/pending-operations/supersede', () => ({
  rejectSupersededInboxConversions: vi.fn(async () => 0),
}))

const COMPANY = 'company-1'
const INVOICE = 'si-1'
const ENTRY = 'je-1'
const PAST = '2000-01-01'
const FUTURE = '2999-01-01'

const STORED = {
  id: INVOICE,
  company_id: COMPANY,
  status: 'registered',
  due_date: FUTURE,
  remaining_amount: 1000,
  is_credit_note: false,
  is_self_billed: false,
  approved_at: null as string | null,
  invoice_date: '2026-06-30',
  supplier_invoice_number: 'F-1001',
  registration_journal_entry_id: null as string | null,
  notes: null as string | null,
}

type Chain = Parameters<TableMockResolver>[0]
const eqValue = (chain: Chain, column: string) => chain.find((c) => c.method === 'eq' && c.args[0] === column)?.args[1]
const isWrite = (chain: Chain) => chain.some((c) => c.method === 'update')

/**
 * A table holding one invoice. A read answers it only to its own company; a
 * write answers the merged row, or nothing when `writeMatches` is false (the
 * compare-and-swap lost). `after` is what a re-read then finds.
 */
function invoiceTable(
  stored: Record<string, unknown> | null,
  options: { writeMatches?: boolean; after?: Record<string, unknown> | null } = {},
): TableMockResolver {
  let written = false
  return (chain) => {
    if (isWrite(chain)) {
      written = true
      if (options.writeMatches === false || !stored) return { data: null }
      const payload = chain.find((c) => c.method === 'update')!.args[0] as Record<string, unknown>
      return { data: { ...stored, ...payload } }
    }
    const row = written && options.after !== undefined ? options.after : stored
    if (!row || eqValue(chain, 'company_id') !== row.company_id || eqValue(chain, 'id') !== row.id) return { data: null }
    return { data: row }
  }
}

function setup(
  table: TableMockResolver,
  companyId = COMPANY,
  others: Parameters<typeof createTableMockSupabase>[0] = {},
) {
  const mock = createTableMockSupabase({ supplier_invoices: table, ...others })
  const ctx = {
    supabase: mock.supabase,
    companyId,
    userId: 'user-1',
    log: { error: () => {}, warn: () => {}, info: () => {} },
  } as unknown as OperationContext
  return { mock, ctx, written: () => mock.payloads('supplier_invoices', 'update') }
}

describe('updateSupplierInvoiceHeader: a purchase under a VAT registration in another country', () => {
  const abroad = { ...STORED, vat_registration_id: 'reg-nl', registration_purchase: 'local_vat', delivery_date: null as string | null }
  const registered = {
    vat_registrations: {
      data: [{
        id: 'reg-nl', country: 'NL', vat_number: 'NL123456789B01', currency: null, rates: [21, 9],
        valid_from: '2026-03-01', valid_to: null, archived_at: null, accounts: [],
      }],
    },
  }
  // Delivered in January: the VAT on the goods is reported on 15 February, before the registration.
  const late = { invoice_date: '2026-03-28', registration_purchase: 'eu_acquisition' }

  it.each<[string, Record<string, unknown>, Parameters<typeof updateSupplierInvoiceHeader>[2]]>([
    ['an invoice date before it started', abroad, { invoice_date: '2026-02-10' }],
    ['a delivery date that takes the VAT there', { ...abroad, ...late }, { delivery_date: '2026-01-20' }],
  ])('refuses %s, in a dry run too', async (_what, stored, patch) => {
    const { ctx, written } = setup(invoiceTable(stored), COMPANY, registered)
    for (const dryRun of [true, false]) {
      expect(await updateSupplierInvoiceHeader(ctx, INVOICE, patch, { dryRun })).toMatchObject({ ok: false, code: 'SI_VAT_REGISTRATION_NOT_ACTIVE' })
    }
    expect(written()).toEqual([])
  })

  it('takes a date it covers, and asks nothing of it when the VAT keeps its day', async () => {
    const moved = setup(invoiceTable(abroad), COMPANY, registered)
    expect(await updateSupplierInvoiceHeader(moved.ctx, INVOICE, { invoice_date: '2026-03-10' })).toMatchObject({ ok: true })
    // A delivery date says nothing about VAT the supplier charged. Dates typed before the rule stay editable.
    const kept = setup(invoiceTable({ ...abroad, invoice_date: '2026-02-01' }), COMPANY, registered)
    expect(await updateSupplierInvoiceHeader(kept.ctx, INVOICE, { delivery_date: '2026-01-20', invoice_date: '2026-02-01' })).toMatchObject({ ok: true })
    expect(kept.mock.tables()).not.toContain('vat_registrations')
  })

  describe('once it is booked', () => {
    // Delivered in January, invoiced in April: the VAT fell due and was booked on 15 February.
    const booked = { ...abroad, registration_purchase: 'eu_acquisition', invoice_date: '2026-04-28', delivery_date: '2026-01-20', registration_journal_entry_id: ENTRY }

    it('keeps the day its VAT is reported on', async () => {
      const { ctx, written, mock } = setup(invoiceTable(booked), COMPANY, registered)
      for (const dryRun of [true, false]) {
        expect(await updateSupplierInvoiceHeader(ctx, INVOICE, { delivery_date: '2026-02-20' }, { dryRun })).toMatchObject({
          ok: false, code: 'SI_EDIT_VERIFIKAT_LOCKED', details: { fields: ['delivery_date'], journal_entry_id: ENTRY },
        })
      }
      expect(written()).toEqual([])
      expect(mock.tables()).not.toContain('vat_registrations')
    })

    it('takes a delivery date in the same month, and any on a purchase dated by its invoice', async () => {
      const month = setup(invoiceTable(booked), COMPANY, registered)
      expect(await updateSupplierInvoiceHeader(month.ctx, INVOICE, { delivery_date: '2026-01-05' })).toMatchObject({ ok: true })
      const local = setup(invoiceTable({ ...booked, registration_purchase: 'local_vat' }), COMPANY, registered)
      expect(await updateSupplierInvoiceHeader(local.ctx, INVOICE, { delivery_date: '2026-02-20' })).toMatchObject({ ok: true })
    })
  })

  it('writes new dates only over the two it judged them with', async () => {
    const pins = async (stored: Record<string, unknown>, patch: Parameters<typeof updateSupplierInvoiceHeader>[2]) => {
      const { ctx, mock } = setup(invoiceTable(stored, { writeMatches: false }), COMPANY, registered)
      expect(await updateSupplierInvoiceHeader(ctx, INVOICE, patch)).toMatchObject({ ok: false, code: 'SI_EDIT_CONFLICT' })
      return [...mock.findCalls('supplier_invoices', 'eq'), ...mock.findCalls('supplier_invoices', 'is')].map(([column, value]) => `${String(column)}=${String(value)}`)
    }
    const goods = { ...abroad, registration_purchase: 'eu_acquisition', invoice_date: '2026-03-10', delivery_date: '2026-02-01' }
    expect(await pins(goods, { invoice_date: '2026-04-30' })).toEqual(expect.arrayContaining(['invoice_date=2026-03-10', 'delivery_date=2026-02-01', 'registration_journal_entry_id=null']))
    // The delivery date alone, which moves the VAT from 30 to 15 April.
    expect(await pins({ ...goods, invoice_date: '2026-04-30', delivery_date: null }, { delivery_date: '2026-03-01' }))
      .toEqual(expect.arrayContaining(['invoice_date=2026-04-30', 'delivery_date=null', 'registration_journal_entry_id=null']))
    expect(await pins({ ...STORED, vat_registration_id: null }, { delivery_date: '2026-03-01' })).not.toContain('invoice_date=2026-06-30')
  })

  it('changes nothing when the registration cannot be read', async () => {
    const { ctx, written } = setup(invoiceTable(abroad), COMPANY, { vat_registrations: { error: { message: 'connection lost' } } })
    expect(await updateSupplierInvoiceHeader(ctx, INVOICE, { invoice_date: '2026-03-10' })).toMatchObject({ ok: false, code: 'UNKNOWN_ERROR' })
    expect(written()).toEqual([])
  })
})

describe('updateSupplierInvoiceHeader: what it changes', () => {
  it('moves the due date of an unpaid invoice and answers the stored row', async () => {
    const { ctx, mock, written } = setup(invoiceTable(STORED))

    const outcome = await updateSupplierInvoiceHeader(ctx, INVOICE, { due_date: '2999-02-01', notes: 'Ny förfallodag' })

    expect(outcome).toMatchObject({ ok: true, data: { id: INVOICE, due_date: '2999-02-01', notes: 'Ny förfallodag' } })
    expect(written()).toEqual([{ due_date: '2999-02-01', notes: 'Ny förfallodag' }])
    // The write holds only while the invoice is still in the status the gate read.
    const pinned = mock.findCalls('supplier_invoices', 'eq').map(([column, value]) => `${String(column)}=${String(value)}`)
    expect(pinned).toContain('status=registered')
    expect(pinned).toContain(`company_id=${COMPANY}`)
  })

  it('writes supplier_invoices only: never a journal entry or a journal line', async () => {
    const booked = { ...STORED, registration_journal_entry_id: ENTRY }
    const { ctx, mock } = setup(invoiceTable(booked))

    await updateSupplierInvoiceHeader(ctx, INVOICE, { due_date: '2999-02-01', payment_reference: '5501200018' })

    // A new due date also reads what pays the invoice (the payment-day warning).
    expect(new Set(mock.tables())).toEqual(new Set(['supplier_invoices', 'supplier_payment_batch_items', 'payment_orders', 'supplier_invoice_provider_handoffs']))
    for (const table of ['supplier_payment_batch_items', 'payment_orders']) {
      for (const method of ['insert', 'update', 'upsert', 'delete']) expect(mock.findCalls(table, method)).toEqual([])
    }
    expect(mock.supabase.rpc).not.toHaveBeenCalled()
  })

  it('a booked invoice still takes due date, reference and notes, and the stored number and date sent back', async () => {
    const booked = { ...STORED, registration_journal_entry_id: ENTRY }
    const { ctx, mock, written } = setup(invoiceTable(booked))

    const outcome = await updateSupplierInvoiceHeader(ctx, INVOICE, {
      due_date: '2999-02-01',
      invoice_date: booked.invoice_date,
      supplier_invoice_number: booked.supplier_invoice_number,
    })

    expect(outcome.ok).toBe(true)
    expect(written()).toHaveLength(1)
    // Nothing the verifikat carries moves, so the entry column is not pinned.
    expect(mock.findCalls('supplier_invoices', 'is').map(([column]) => column)).not.toContain('registration_journal_entry_id')
  })

  it('an unbooked invoice takes a new date, pinned against a registration entry posted meanwhile', async () => {
    const { ctx, mock, written } = setup(invoiceTable(STORED))

    const outcome = await updateSupplierInvoiceHeader(ctx, INVOICE, { invoice_date: '2026-07-15' })

    expect(outcome.ok).toBe(true)
    expect(written()).toEqual([{ invoice_date: '2026-07-15' }])
    expect(mock.findCalls('supplier_invoices', 'is')).toContainEqual(['registration_journal_entry_id', null])
  })

  it('the overdue label follows the due date, both ways, and keeps an attest', async () => {
    const overdue = { ...STORED, status: 'overdue', due_date: PAST, approved_at: '2026-01-01T08:00:00Z' }
    const back = setup(invoiceTable(overdue))
    await updateSupplierInvoiceHeader(back.ctx, INVOICE, { due_date: FUTURE })
    expect(back.written()).toEqual([{ due_date: FUTURE, status: 'approved' }])

    const late = setup(invoiceTable(STORED))
    await updateSupplierInvoiceHeader(late.ctx, INVOICE, { due_date: PAST })
    expect(late.written()).toEqual([{ due_date: PAST, status: 'overdue' }])
  })

  it('keepStatus leaves the label to the daily check', async () => {
    const { ctx, written } = setup(invoiceTable(STORED))
    await updateSupplierInvoiceHeader(ctx, INVOICE, { due_date: PAST }, { keepStatus: true })
    expect(written()).toEqual([{ due_date: PAST }])
  })

  it('a dry run answers the resulting header with each change, and writes nothing', async () => {
    const { ctx, written } = setup(invoiceTable(STORED))

    const outcome = await updateSupplierInvoiceHeader(
      ctx,
      INVOICE,
      { due_date: PAST, supplier_invoice_number: STORED.supplier_invoice_number },
      { dryRun: true },
    )

    expect(outcome).toMatchObject({
      ok: true,
      dryRun: true,
      preview: {
        id: INVOICE,
        due_date: PAST,
        status: 'overdue',
        // The number sent back unchanged is not a change.
        changes: { due_date: { from: FUTURE, to: PAST } },
      },
    })
    expect(written()).toEqual([])
  })
})

describe('updateSupplierInvoiceHeader: an open bank payment keeps its day', () => {
  const ORDER_DAY = '2999-03-15'
  const order = (fields: Record<string, unknown> = {}) => ({
    id: 'po-1',
    supplier_invoice_id: INVOICE,
    status: 'accepted',
    created_at: '2026-06-01T09:00:00Z',
    requested_execution_date: ORDER_DAY,
    supplier_invoice_payment_id: null,
    provider_status: 'ACSP',
    provider_error_code: null,
    ...fields,
  })
  const withOrder = (row: Record<string, unknown> | null) => ({
    supplier_payment_batch_items: { data: [] },
    payment_orders: { data: row ? [row] : [] },
  })

  it('a new due date apart from the payment day warns with the order and its day, and the date still changes', async () => {
    const { ctx, written } = setup(invoiceTable(STORED), COMPANY, withOrder(order()))

    const outcome = await updateSupplierInvoiceHeader(ctx, INVOICE, { due_date: '2999-02-01' })

    expect(outcome).toMatchObject({ ok: true, data: { due_date: '2999-02-01' } })
    expect(written()).toEqual([{ due_date: '2999-02-01' }])
    const warnings = outcome.ok && !outcome.dryRun ? outcome.warnings : undefined
    expect(warnings).toEqual([
      expect.objectContaining({ code: PAYMENT_DAY_NOT_MOVED_WARNING, payment_order_id: 'po-1', requested_execution_date: ORDER_DAY }),
    ])
    expect(warnings?.[0].message_sv).toContain(ORDER_DAY)
    expect(warnings?.[0].message_en).toContain(ORDER_DAY)
  })

  it('a dry run says the same in preview.warnings and writes nothing', async () => {
    const { ctx, written } = setup(invoiceTable(STORED), COMPANY, withOrder(order({ status: 'approved' })))

    const outcome = await updateSupplierInvoiceHeader(ctx, INVOICE, { due_date: '2999-02-01' }, { dryRun: true })

    expect(outcome).toMatchObject({
      ok: true,
      dryRun: true,
      preview: { warnings: [expect.objectContaining({ code: PAYMENT_DAY_NOT_MOVED_WARNING, payment_order_id: 'po-1' })] },
    })
    expect(written()).toEqual([])
  })

  it('says nothing when the day is the new due date, the order executed, nothing pays the invoice, or the due date stays', async () => {
    const cases: Array<[Record<string, unknown> | null, Record<string, string>]> = [
      [order(), { due_date: ORDER_DAY }],
      [order({ status: 'executed' }), { due_date: '2999-02-01' }],
      [null, { due_date: '2999-02-01' }],
      [order(), { notes: 'Ny anteckning' }],
      [order(), { due_date: STORED.due_date, notes: 'Samma datum' }],
    ]
    for (const [row, patch] of cases) {
      const { ctx } = setup(invoiceTable(STORED), COMPANY, withOrder(row))
      const outcome = await updateSupplierInvoiceHeader(ctx, INVOICE, patch)
      expect(outcome.ok).toBe(true)
      expect(outcome.ok && !outcome.dryRun ? outcome.warnings : 'dry').toBeUndefined()
    }
  })

  it('a failed read of the orders is a warning of its own, never "no payment", and never stops the change', async () => {
    const { ctx, written } = setup(invoiceTable(STORED), COMPANY, {
      supplier_payment_batch_items: { data: [] },
      payment_orders: { data: null, error: { message: 'boom' } },
    })

    const outcome = await updateSupplierInvoiceHeader(ctx, INVOICE, { due_date: '2999-02-01' })

    expect(written()).toEqual([{ due_date: '2999-02-01' }])
    expect(outcome).toMatchObject({ ok: true, warnings: [{ code: 'SI_BANK_PAYMENT_CHECK_FAILED' }] })
  })
})

describe('updateSupplierInvoiceHeader: "dras automatiskt" where the app offers it', () => {
  const UNMARKED = { ...STORED, status: 'approved', approved_at: '2026-07-01T08:00:00Z', total: 1000, credited_invoice_id: null, auto_debit: false }
  const payments = (batches: unknown[] = [], orders: unknown[] = []) => ({
    supplier_payment_batch_items: { data: batches },
    payment_orders: { data: orders },
  })
  const ORDER = {
    id: 'po-1',
    supplier_invoice_id: INVOICE,
    status: 'accepted',
    created_at: '2026-06-01T09:00:00Z',
    requested_execution_date: FUTURE,
    supplier_invoice_payment_id: null,
    provider_status: 'ACSP',
    provider_error_code: null,
  }
  const FILE_ROW = { supplier_invoice_id: INVOICE, batch: { id: 'batch-1', status: 'created', created_at: '2026-06-01T09:00:00Z' } }

  it('marks an unpaid invoice that nothing pays', async () => {
    const { ctx, written } = setup(invoiceTable(UNMARKED), COMPANY, payments())

    const outcome = await updateSupplierInvoiceHeader(ctx, INVOICE, { auto_debit: true })

    expect(outcome).toMatchObject({ ok: true, data: { auto_debit: true } })
    expect(written()).toEqual([{ auto_debit: true }])
  })

  it('refuses while a bank payment or a payment file carries the invoice, dry run included: it would be paid twice', async () => {
    const cases: Array<[ReturnType<typeof payments>, Record<string, unknown>]> = [
      [payments([], [ORDER]), { reason: 'bank_payment', payment_order_id: 'po-1' }],
      [payments([FILE_ROW]), { reason: 'payment_file', batch_id: 'batch-1' }],
    ]
    for (const [others, details] of cases) {
      for (const dryRun of [true, false]) {
        const { ctx, written } = setup(invoiceTable(UNMARKED), COMPANY, others)
        const outcome = await updateSupplierInvoiceHeader(ctx, INVOICE, { auto_debit: true }, { dryRun })
        expect(outcome).toMatchObject({ ok: false, code: 'SI_AUTO_DEBIT_PAYMENT_UNDER_WAY', details })
        expect(written()).toEqual([])
      }
    }
  })

  it('a cancelled payment file or a failed bank payment carries nothing', async () => {
    const { ctx, written } = setup(
      invoiceTable(UNMARKED),
      COMPANY,
      payments([{ ...FILE_ROW, batch: { ...FILE_ROW.batch, status: 'cancelled' } }], [{ ...ORDER, status: 'failed' }]),
    )

    const outcome = await updateSupplierInvoiceHeader(ctx, INVOICE, { auto_debit: true })

    expect(outcome.ok).toBe(true)
    expect(written()).toEqual([{ auto_debit: true }])
  })

  it('refuses a credit note, by its flag or by its sign', async () => {
    for (const credit of [
      { ...UNMARKED, is_credit_note: true, credited_invoice_id: 'si-0', total: -1000 },
      { ...UNMARKED, total: -1000, remaining_amount: -1000 },
    ]) {
      const { ctx, written } = setup(invoiceTable(credit), COMPANY, payments())
      const outcome = await updateSupplierInvoiceHeader(ctx, INVOICE, { auto_debit: true })
      expect(outcome).toMatchObject({ ok: false, code: 'SI_AUTO_DEBIT_CREDIT_NOTE' })
      expect(written()).toEqual([])
    }
  })

  it('a failed read of the payments refuses: it is never taken for "no payment"', async () => {
    const { ctx, written } = setup(invoiceTable(UNMARKED), COMPANY, {
      supplier_payment_batch_items: { data: [] },
      payment_orders: { data: null, error: { message: 'boom' } },
    })

    const outcome = await updateSupplierInvoiceHeader(ctx, INVOICE, { auto_debit: true })

    expect(outcome).toMatchObject({ ok: false, code: 'UNKNOWN_ERROR' })
    expect(written()).toEqual([])
  })

  it('taking the mark off, or sending back a mark already set, reads no payment and is never refused', async () => {
    for (const [stored, patch] of [
      [{ ...UNMARKED, auto_debit: true }, { auto_debit: false }],
      [{ ...UNMARKED, auto_debit: true }, { auto_debit: true }],
      [{ ...UNMARKED, total: -1000 }, { auto_debit: false }],
    ] as const) {
      const { ctx, mock } = setup(invoiceTable(stored), COMPANY, payments([FILE_ROW], [ORDER]))
      const outcome = await updateSupplierInvoiceHeader(ctx, INVOICE, patch)
      expect(outcome.ok).toBe(true)
      expect(mock.tables()).not.toContain('payment_orders')
    }
  })

  it('the write holds only while the mark is what the checks read: a change made in between is never overwritten', async () => {
    const pinnedMark = (mock: ReturnType<typeof setup>['mock']) =>
      mock.findCalls('supplier_invoices', 'eq').filter(([column]) => column === 'auto_debit').map(([, value]) => value)
    for (const [stored, patch] of [
      [UNMARKED, { auto_debit: true }],
      [UNMARKED, { auto_debit: false }],
      [{ ...UNMARKED, auto_debit: true }, { auto_debit: false }],
    ] as const) {
      const { ctx, mock } = setup(invoiceTable(stored), COMPANY, payments())
      const outcome = await updateSupplierInvoiceHeader(ctx, INVOICE, patch)
      expect(outcome.ok).toBe(true)
      expect(pinnedMark(mock)).toEqual([stored.auto_debit])
    }

    // A patch without the mark leaves it out of the write's conditions.
    const notes = setup(invoiceTable(UNMARKED), COMPANY, payments())
    await updateSupplierInvoiceHeader(notes.ctx, INVOICE, { notes: 'Autogiro' })
    expect(pinnedMark(notes.mock)).toEqual([])

    // Set meanwhile by someone else: the stored value sent back matches no row.
    const { ctx } = setup(invoiceTable(UNMARKED, { writeMatches: false, after: { ...UNMARKED, auto_debit: true } }), COMPANY, payments())
    const outcome = await updateSupplierInvoiceHeader(ctx, INVOICE, { auto_debit: false })
    expect(outcome).toMatchObject({ ok: false, code: 'SI_EDIT_CONFLICT' })
  })

  it('a payment made after the check is refused the mark by the database, answered as the rule refuses it', async () => {
    const refusal = {
      code: '23514',
      message: 'SI_AUTO_DEBIT_PAYMENT_UNDER_WAY',
      details: JSON.stringify({ reason: 'payment_file', batch_id: 'batch-2', supplier_invoice_id: INVOICE }),
    }
    const table: TableMockResolver = (chain) => (isWrite(chain) ? { data: null, error: refusal } : invoiceTable(UNMARKED)(chain))
    const { ctx } = setup(table, COMPANY, payments())

    const outcome = await updateSupplierInvoiceHeader(ctx, INVOICE, { auto_debit: true })

    expect(outcome).toMatchObject({
      ok: false,
      code: 'SI_AUTO_DEBIT_PAYMENT_UNDER_WAY',
      details: { reason: 'payment_file', batch_id: 'batch-2' },
    })

    // Any other failed write stays a failure.
    const other: TableMockResolver = (chain) =>
      isWrite(chain) ? { data: null, error: { code: '23514', message: 'violates check constraint' } } : invoiceTable(UNMARKED)(chain)
    const failed = setup(other, COMPANY, payments())
    expect(await updateSupplierInvoiceHeader(failed.ctx, INVOICE, { auto_debit: true })).toMatchObject({ ok: false, code: 'UNKNOWN_ERROR' })
  })

  it('finds the payment when the id comes in upper case', async () => {
    const ID = '3b4c5d6e-7f80-4a1b-9c2d-0e1f2a3b4c5d'
    const stored = { ...UNMARKED, id: ID }
    const table: TableMockResolver = (chain) =>
      !isWrite(chain) && String(eqValue(chain, 'id')).toLowerCase() === ID ? { data: stored } : { data: null }
    const { ctx, written } = setup(table, COMPANY, payments([], [{ ...ORDER, supplier_invoice_id: ID }]))

    const outcome = await updateSupplierInvoiceHeader(ctx, ID.toUpperCase(), { auto_debit: true })

    expect(outcome).toMatchObject({ ok: false, code: 'SI_AUTO_DEBIT_PAYMENT_UNDER_WAY', details: { reason: 'bank_payment' } })
    expect(written()).toEqual([])
  })
})

describe('updateSupplierInvoiceHeader: what it refuses', () => {
  it('an update with no field is a validation error before anything is read', async () => {
    const { ctx, mock } = setup(invoiceTable(STORED))
    const outcome = await updateSupplierInvoiceHeader(ctx, INVOICE, { due_date: undefined })
    expect(outcome).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' })
    expect(mock.tables()).toEqual([])
  })

  it('an unknown invoice is not found', async () => {
    const { ctx, written } = setup(invoiceTable(null))
    expect(await updateSupplierInvoiceHeader(ctx, INVOICE, { notes: 'x' })).toMatchObject({ ok: false, code: 'SI_NOT_FOUND' })
    expect(written()).toEqual([])
  })

  it("another company's invoice is not found, dry run included", async () => {
    const { ctx, written } = setup(invoiceTable(STORED), 'company-2')
    expect(await updateSupplierInvoiceHeader(ctx, INVOICE, { notes: 'x' })).toMatchObject({ ok: false, code: 'SI_NOT_FOUND' })
    expect(await updateSupplierInvoiceHeader(ctx, INVOICE, { notes: 'x' }, { dryRun: true })).toMatchObject({
      ok: false,
      code: 'SI_NOT_FOUND',
    })
    expect(written()).toEqual([])
  })

  it.each(['paid', 'partially_paid', 'credited', 'reversed'])('a %s invoice is refused', async (status) => {
    const { ctx, written } = setup(invoiceTable({ ...STORED, status }))
    const outcome = await updateSupplierInvoiceHeader(ctx, INVOICE, { due_date: FUTURE })
    expect(outcome).toMatchObject({ ok: false, code: 'SI_EDIT_INVALID_STATUS', details: { currentStatus: status } })
    expect(written()).toEqual([])
  })

  it.each([
    [{ invoice_date: '2026-07-15' }, ['invoice_date']],
    [{ supplier_invoice_number: 'F-2002' }, ['supplier_invoice_number']],
    [{ invoice_date: '2026-07-15', supplier_invoice_number: 'F-2002', due_date: FUTURE }, ['invoice_date', 'supplier_invoice_number']],
  ])('a field the posted registration verifikat carries is refused: %j', async (patch, fields) => {
    const { ctx, written } = setup(invoiceTable({ ...STORED, registration_journal_entry_id: ENTRY }))

    const live = await updateSupplierInvoiceHeader(ctx, INVOICE, patch)
    const dry = await updateSupplierInvoiceHeader(ctx, INVOICE, patch, { dryRun: true })

    for (const outcome of [live, dry]) {
      expect(outcome).toMatchObject({
        ok: false,
        code: 'SI_EDIT_VERIFIKAT_LOCKED',
        details: { fields, journal_entry_id: ENTRY },
      })
    }
    expect(written()).toEqual([])
  })

  it('an issued self-billing invoice keeps its number', async () => {
    const { ctx, written } = setup(invoiceTable({ ...STORED, is_self_billed: true }))
    const outcome = await updateSupplierInvoiceHeader(ctx, INVOICE, { supplier_invoice_number: 'SF-099' })
    expect(outcome).toMatchObject({ ok: false, code: 'SI_SELF_BILL_IMMUTABLE', details: { fields: ['supplier_invoice_number'] } })
    expect(written()).toEqual([])
  })

  it("a door's own gate is asked first and can only refuse", async () => {
    const { ctx, written } = setup(invoiceTable({ ...STORED, status: 'approved' }))
    const outcome = await updateSupplierInvoiceHeader(
      ctx,
      INVOICE,
      { notes: 'x' },
      { doorGate: (existing) => (existing.status === 'registered' ? null : { ok: false, code: 'SI_NOT_DRAFT' }) },
    )
    expect(outcome).toMatchObject({ ok: false, code: 'SI_NOT_DRAFT' })
    expect(written()).toEqual([])
  })

  it('a registration entry that lands between the read and the write is reported as the lock', async () => {
    const { ctx } = setup(
      invoiceTable(STORED, { writeMatches: false, after: { ...STORED, registration_journal_entry_id: ENTRY } }),
    )
    const outcome = await updateSupplierInvoiceHeader(ctx, INVOICE, { invoice_date: '2026-07-15' })
    expect(outcome).toMatchObject({
      ok: false,
      code: 'SI_EDIT_VERIFIKAT_LOCKED',
      details: { fields: ['invoice_date'], journal_entry_id: ENTRY, reason: 'race' },
    })
  })

  it('a payment that lands between the read and the write is a conflict, not an edit of a paid invoice', async () => {
    const { ctx } = setup(invoiceTable(STORED, { writeMatches: false, after: { ...STORED, status: 'paid' } }))
    const outcome = await updateSupplierInvoiceHeader(ctx, INVOICE, { notes: 'x' })
    expect(outcome).toMatchObject({
      ok: false,
      code: 'SI_EDIT_CONFLICT',
      details: { expectedStatus: 'registered', reason: 'race' },
    })
  })

  it('a failed read or write is a failure, never a silent success', async () => {
    const readFails = setup(() => ({ data: null, error: { message: 'boom' } }))
    expect(await updateSupplierInvoiceHeader(readFails.ctx, INVOICE, { notes: 'x' })).toMatchObject({
      ok: false,
      code: 'UNKNOWN_ERROR',
    })

    const writeFails = setup((chain) => (isWrite(chain) ? { data: null, error: { message: 'boom' } } : { data: STORED }))
    expect(await updateSupplierInvoiceHeader(writeFails.ctx, INVOICE, { notes: 'x' })).toMatchObject({
      ok: false,
      code: 'UNKNOWN_ERROR',
    })
  })
})

describe('updateSupplierInvoiceHeader: an underlag attached afterwards (document_id)', () => {
  const DOC = 'doc-1'
  const ITEM = 'item-1'
  const FREE_DOC = {
    id: DOC,
    journal_entry_id: null as string | null,
    is_current_version: true,
    file_name: 'faktura.pdf',
    mime_type: 'application/pdf',
    file_size_bytes: 1000,
  }
  const OPEN_ITEM = { id: ITEM, document_id: DOC, source: 'email', created_at: '2026-12-01T08:00:00Z', extracted_data: null }

  beforeEach(() => {
    vi.clearAllMocks()
  })

  /** The invoice table, answering the "another invoice holds it" read with `other`. */
  function withOtherInvoice(table: TableMockResolver, other: { id: string } | null = null): TableMockResolver {
    return (chain) => (eqValue(chain, 'document_id') !== undefined && !isWrite(chain) ? { data: other } : table(chain))
  }

  const hasCall = (chain: Chain, method: string) => chain.some((c) => c.method === method)
  const updatePayload = (chain: Chain) => chain.find((c) => c.method === 'update')?.args[0] as Record<string, unknown> | undefined

  function underlagSetup(
    stored: Record<string, unknown> = STORED,
    options: {
      document?: Record<string, unknown> | null
      other?: { id: string } | null
      /** The open inbox item carrying the document; null when none does. */
      openItem?: Record<string, unknown> | null
      pinned?: boolean
      /** Whether the claim of the item matches it (false: another door took it meanwhile). */
      claimWins?: boolean
      write?: { writeMatches?: boolean; after?: Record<string, unknown> | null }
    } = {},
  ) {
    const document = options.document === undefined ? FREE_DOC : options.document
    const openItem = options.openItem === undefined ? OPEN_ITEM : options.openItem
    return setup(withOtherInvoice(invoiceTable(stored, options.write), options.other ?? null), COMPANY, {
      // The check's own read (one row), then the available-documents read (a list).
      document_attachments: (chain) =>
        hasCall(chain, 'in') ? { data: document && document.journal_entry_id === null && document.is_current_version ? [document] : [] } : { data: document },
      transactions: { data: options.pinned ? [{ document_id: DOC }] : [] },
      invoice_inbox_items: (chain) => {
        if (isWrite(chain)) {
          // The claim names the invoice; the release clears it.
          if (updatePayload(chain)?.created_supplier_invoice_id === INVOICE) return { data: options.claimWins === false ? [] : [{ id: ITEM }] }
          return { data: [] }
        }
        if (hasCall(chain, 'maybeSingle')) return { data: openItem ? { id: openItem.id } : null }
        return { data: openItem ? [openItem] : [] }
      },
    })
  }

  it('claims the inbox item first, attaches the document, and anchors it', async () => {
    const { ctx, mock, written } = underlagSetup()

    const outcome = await updateSupplierInvoiceHeader(ctx, INVOICE, { document_id: DOC })

    expect(outcome).toMatchObject({ ok: true, data: { id: INVOICE, document_id: DOC } })
    expect(written()).toEqual([{ document_id: DOC }])
    // Never in place of an underlag attached meanwhile.
    expect(mock.findCalls('supplier_invoices', 'is')).toContainEqual(['document_id', null])
    // The item is claimed before the invoice is written, only while it is open.
    const order = mock.tables().filter((table) => table === 'invoice_inbox_items' || table === 'supplier_invoices')
    expect(order.lastIndexOf('invoice_inbox_items')).toBeLessThan(order.lastIndexOf('supplier_invoices'))
    expect(mock.payloads('invoice_inbox_items', 'update')).toEqual([{ created_supplier_invoice_id: INVOICE }])
    const guarded = mock.findCalls('invoice_inbox_items', 'is').map(([column]) => column)
    expect(guarded).toEqual(
      expect.arrayContaining(['created_supplier_invoice_id', 'created_journal_entry_id', 'matched_transaction_id', 'routed_to_arkiv_at']),
    )
    expect(rejectSupersededInboxConversions).toHaveBeenCalledWith(mock.supabase, COMPANY, ITEM, INVOICE)
    expect(anchorSupplierInvoiceDocument).toHaveBeenCalledWith(mock.supabase, COMPANY, INVOICE)
    // Nothing is booked: no journal table, no RPC.
    expect(mock.tables()).not.toContain('journal_entries')
    expect(mock.supabase.rpc).not.toHaveBeenCalled()
  })

  it('refuses when another door took the item between the check and the attach, and writes no invoice', async () => {
    const { ctx, written } = underlagSetup(STORED, { claimWins: false })
    const outcome = await updateSupplierInvoiceHeader(ctx, INVOICE, { document_id: DOC })
    expect(outcome).toMatchObject({
      ok: false,
      code: 'SI_UNDERLAG_NOT_AVAILABLE',
      details: { document_id: DOC, reason: 'inbox_item_taken', inbox_item_id: ITEM, race: true },
    })
    expect(written()).toEqual([])
    expect(anchorSupplierInvoiceDocument).not.toHaveBeenCalled()
  })

  it('gives the item back when the invoice write after the claim loses its race', async () => {
    const { ctx, mock } = underlagSetup(STORED, { write: { writeMatches: false, after: { ...STORED, document_id: 'doc-9' } } })
    const outcome = await updateSupplierInvoiceHeader(ctx, INVOICE, { document_id: DOC })
    expect(outcome).toMatchObject({ ok: false, code: 'SI_UNDERLAG_ALREADY_ATTACHED', details: { document_id: 'doc-9', reason: 'race' } })
    expect(mock.payloads('invoice_inbox_items', 'update')).toEqual([
      { created_supplier_invoice_id: INVOICE },
      { created_supplier_invoice_id: null },
    ])
    // Only while the item still names this invoice.
    expect(mock.findCalls('invoice_inbox_items', 'eq')).toContainEqual(['created_supplier_invoice_id', INVOICE])
    expect(anchorSupplierInvoiceDocument).not.toHaveBeenCalled()
  })

  it('gives the item back when the invoice write fails', async () => {
    const failing: TableMockResolver = (chain) =>
      isWrite(chain) ? { data: null, error: { message: 'boom' } } : invoiceTable(STORED)(chain)
    const { ctx, mock } = setup(withOtherInvoice(failing), COMPANY, {
      document_attachments: (chain) => (hasCall(chain, 'in') ? { data: [FREE_DOC] } : { data: FREE_DOC }),
      transactions: { data: [] },
      invoice_inbox_items: (chain) =>
        isWrite(chain)
          ? { data: updatePayload(chain)?.created_supplier_invoice_id === INVOICE ? [{ id: ITEM }] : [] }
          : hasCall(chain, 'maybeSingle')
            ? { data: { id: ITEM } }
            : { data: [OPEN_ITEM] },
    })
    const outcome = await updateSupplierInvoiceHeader(ctx, INVOICE, { document_id: DOC })
    expect(outcome).toMatchObject({ ok: false, code: 'UNKNOWN_ERROR' })
    expect(mock.payloads('invoice_inbox_items', 'update')).toEqual([
      { created_supplier_invoice_id: INVOICE },
      { created_supplier_invoice_id: null },
    ])
  })

  it('never replaces the underlag an invoice has', async () => {
    const { ctx, mock, written } = underlagSetup({ ...STORED, document_id: 'doc-0' })
    const outcome = await updateSupplierInvoiceHeader(ctx, INVOICE, { document_id: DOC })
    expect(outcome).toMatchObject({ ok: false, code: 'SI_UNDERLAG_ALREADY_ATTACHED', details: { document_id: 'doc-0' } })
    expect(written()).toEqual([])
    expect(mock.findCalls('invoice_inbox_items', 'update')).toEqual([])
    expect(anchorSupplierInvoiceDocument).not.toHaveBeenCalled()
  })

  it('takes the attached document sent back as no change', async () => {
    const { ctx, mock } = underlagSetup({ ...STORED, document_id: DOC })
    const outcome = await updateSupplierInvoiceHeader(ctx, INVOICE, { document_id: DOC, notes: 'Kontrollerad' })
    expect(outcome.ok).toBe(true)
    expect(mock.tables()).not.toContain('document_attachments')
    expect(mock.findCalls('invoice_inbox_items', 'update')).toEqual([])
    expect(anchorSupplierInvoiceDocument).not.toHaveBeenCalled()
  })

  it('takes only the document of an open inbox item, and says why another is refused', async () => {
    const cases: Array<[Parameters<typeof underlagSetup>[1], string]> = [
      [{ document: { ...FREE_DOC, is_current_version: false } }, 'superseded'],
      [{ document: { ...FREE_DOC, journal_entry_id: 'je-9' } }, 'on_verifikat'],
      // An utlägg's receipt, a customer invoice's attachment or a taken item: no open inbox item carries it.
      [{ openItem: null }, 'not_in_inbox'],
      // Pinned to a bank row: the inbox picker does not offer it either.
      [{ pinned: true }, 'not_in_inbox'],
      [{ other: { id: 'si-2' } }, 'other_supplier_invoice'],
    ]
    for (const [options, reason] of cases) {
      const { ctx, mock, written } = underlagSetup(STORED, options)
      const outcome = await updateSupplierInvoiceHeader(ctx, INVOICE, { document_id: DOC })
      expect(outcome, reason).toMatchObject({ ok: false, code: 'SI_UNDERLAG_NOT_AVAILABLE', details: { document_id: DOC, reason } })
      expect(written(), reason).toEqual([])
      expect(mock.findCalls('invoice_inbox_items', 'update'), reason).toEqual([])
    }
    expect(anchorSupplierInvoiceDocument).not.toHaveBeenCalled()
  })

  it('answers a document of another company, or none, as not found', async () => {
    const { ctx, written } = underlagSetup(STORED, { document: null })
    const outcome = await updateSupplierInvoiceHeader(ctx, INVOICE, { document_id: DOC })
    expect(outcome).toMatchObject({ ok: false, code: 'SI_UNDERLAG_NOT_FOUND' })
    expect(written()).toEqual([])
  })

  it("keeps a self-billing invoice's own document", async () => {
    const { ctx, written } = underlagSetup({ ...STORED, is_self_billed: true })
    const outcome = await updateSupplierInvoiceHeader(ctx, INVOICE, { document_id: DOC })
    expect(outcome).toMatchObject({ ok: false, code: 'SI_SELF_BILL_IMMUTABLE', details: { fields: ['document_id'] } })
    expect(written()).toEqual([])
  })

  it('attaches nothing to a paid invoice: the status rule of the header holds', async () => {
    const { ctx, written } = underlagSetup({ ...STORED, status: 'paid', remaining_amount: 0 })
    const outcome = await updateSupplierInvoiceHeader(ctx, INVOICE, { document_id: DOC })
    expect(outcome).toMatchObject({ ok: false, code: 'SI_EDIT_INVALID_STATUS' })
    expect(written()).toEqual([])
  })

  it('a dry run checks the document and claims, writes and anchors nothing', async () => {
    const { ctx, mock, written } = underlagSetup()
    const outcome = await updateSupplierInvoiceHeader(ctx, INVOICE, { document_id: DOC }, { dryRun: true })
    expect(outcome).toMatchObject({ ok: true, dryRun: true, preview: { document_id: DOC, changes: { document_id: { from: null, to: DOC } } } })
    expect(written()).toEqual([])
    expect(mock.findCalls('invoice_inbox_items', 'update')).toEqual([])
    expect(anchorSupplierInvoiceDocument).not.toHaveBeenCalled()
  })
})
