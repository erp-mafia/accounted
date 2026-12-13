/**
 * Byt leverantör on an invoice registered on the wrong supplier: what the
 * row, the reads and the verifikat decide before the move, and how the one
 * database call that makes it (change_supplier_invoice_supplier) is asked and
 * answered. The function itself, its lock and what interleaves with it run
 * on real Postgres in tests/pg/change-supplier.pg.test.ts and
 * tests/pg/change-supplier-interleaving.pg.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createRowsMockSupabase, createTableMockSupabase, type TableMockResolver } from '@/tests/helpers'

vi.mock('@/lib/core/bookkeeping/journal-entry-corrections', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/core/bookkeeping/journal-entry-corrections')>()),
  correctJournalEntryMetadata: vi.fn(async (_ctx: unknown, _id: string, _input: unknown, options?: { dryRun?: boolean }) =>
    options?.dryRun ? { ok: true, dryRun: true, preview: { changed: true } } : { ok: true, data: { rattelse_id: 'log-1' } },
  ),
}))

// The move goes through the service role's client, whichever door called:
// the function is granted to the service role only.
const service = vi.hoisted(() => ({ client: null as unknown }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => service.client }))

import { correctJournalEntryMetadata } from '@/lib/core/bookkeeping/journal-entry-corrections'
import { changeSupplierInvoiceSupplier, verifikatTextWithSupplier } from '../change-supplier'
import { supplierChangeRowRefusal } from '../change-supplier-rules'

const COMPANY = 'company-1'
const WRONG = 'supplier-wrong'
const RIGHT = 'supplier-right'
const MOVE_RPC = 'rpc:change_supplier_invoice_supplier'
const log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, child: () => log } as never

function invoice(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'si-1',
    company_id: COMPANY,
    supplier_id: WRONG,
    status: 'registered',
    is_credit_note: false,
    is_self_billed: false,
    approved_at: null,
    paid_amount: 0,
    remaining_amount: 1250,
    paid_at: null,
    payment_journal_entry_id: null,
    transaction_id: null,
    due_date: '2099-01-01',
    bank_entered_at: null,
    supplier_invoice_number: 'F-2041',
    arrival_number: 7,
    registration_journal_entry_id: null,
    ...overrides,
  }
}

const supplier = (id: string, name: string, kind = 'swedish_business', extra: Record<string, unknown> = {}) => ({
  id,
  company_id: COMPANY,
  name,
  supplier_type: kind,
  archived_at: null,
  ...extra,
})

function tables(overrides: Partial<Record<string, Record<string, unknown>[]>> = {}) {
  return {
    supplier_invoices: [invoice()],
    suppliers: [supplier(WRONG, 'Fel Leverantör AB'), supplier(RIGHT, 'Rätt Leverantör AB')],
    supplier_invoice_payments: [],
    supplier_invoice_attestations: [],
    supplier_payment_batch_items: [],
    payment_orders: [],
    journal_entries: [],
    ...overrides,
  } as Record<string, Record<string, unknown>[]>
}

const BOOKED_TEXT = 'Leverantörsfaktura F-2041, Fel Leverantör AB (ankomstnr 7)'
const booked = (description = BOOKED_TEXT) =>
  tables({
    supplier_invoices: [invoice({ registration_journal_entry_id: 'je-1' })],
    journal_entries: [{ id: 'je-1', company_id: COMPANY, description }],
  })

type Write = { table: string; method: string; row: unknown }
type MoveAnswer = { data?: unknown; error?: unknown }

/**
 * The service reading `rows` through the request's client and moving through
 * the service role's, which answers `answer` (the function's jsonb, or the
 * error it raised).
 */
function run(
  rows: Record<string, Record<string, unknown>[]>,
  options: { dryRun?: boolean; answer?: MoveAnswer | TableMockResolver; logError?: (...args: unknown[]) => void } = {},
) {
  const writes: Write[] = []
  const mock = createRowsMockSupabase(rows, writes)
  const serviceMock = createTableMockSupabase({ [MOVE_RPC]: options.answer ?? { data: { ok: true, corrected_journal_entry_id: null } } })
  service.client = serviceMock.supabase
  const outcome = changeSupplierInvoiceSupplier(
    {
      supabase: mock.supabase as unknown as SupabaseClient,
      companyId: COMPANY,
      userId: 'user-1',
      log: options.logError ? ({ ...(log as object), error: options.logError } as never) : log,
    },
    'si-1',
    RIGHT,
    { dryRun: options.dryRun },
  )
  /** The arguments the move was called with; undefined when it never was. */
  const moveArgs = () => serviceMock.findCall(MOVE_RPC, 'rpc')?.[0] as Record<string, unknown> | undefined
  return { outcome, writes, mock, moveArgs }
}

/** What the move compares on the locked row and the two cards, as the checks read them. */
const AS_READ = {
  status: 'registered',
  paid_amount: 0,
  remaining_amount: 1250,
  paid_at: null,
  payment_journal_entry_id: null,
  transaction_id: null,
  approved_at: null,
  bank_entered_at: null,
  registration_journal_entry_id: null,
  from_supplier_type: 'swedish_business',
  to_supplier_type: 'swedish_business',
}

beforeEach(() => vi.clearAllMocks())

describe('verifikatTextWithSupplier', () => {
  const inv = { supplier_invoice_number: 'F-2041', arrival_number: 7 }

  it('puts the new supplier in the place the registration wrote it', () => {
    expect(verifikatTextWithSupplier('Leverantörsfaktura F-2041, Fel Leverantör AB (ankomstnr 7)', inv, 'Fel Leverantör AB', 'Rätt AB')).toBe(
      'Leverantörsfaktura F-2041, Rätt AB (ankomstnr 7)',
    )
  })

  it('also when the card was renamed after the registration', () => {
    expect(verifikatTextWithSupplier('Leverantörsfaktura F-2041, Fel Lev (ankomstnr 7)', inv, 'Fel Leverantör AB', 'Rätt AB')).toBe(
      'Leverantörsfaktura F-2041, Rätt AB (ankomstnr 7)',
    )
  })

  it('an invoice without a number', () => {
    expect(
      verifikatTextWithSupplier('Leverantörsfaktura, Fel AB (ankomstnr 7)', { supplier_invoice_number: null, arrival_number: 7 }, 'Fel AB', 'Rätt AB'),
    ).toBe('Leverantörsfaktura, Rätt AB (ankomstnr 7)')
  })

  it('a text corrected by hand gets the old name replaced where it stands', () => {
    expect(verifikatTextWithSupplier('Faktura från Fel AB, mars', inv, 'Fel AB', 'Rätt AB')).toBe('Faktura från Rätt AB, mars')
  })

  it('a text that does not name the old supplier needs no correction, nor one that already says the new', () => {
    expect(verifikatTextWithSupplier('Leasing mars', inv, 'Fel AB', 'Rätt AB')).toBeNull()
    expect(verifikatTextWithSupplier('Leverantörsfaktura F-2041, Rätt AB (ankomstnr 7)', inv, 'Fel AB', 'Rätt AB')).toBeNull()
  })

  it('the old name inside the new one or inside a longer word is no name of the old supplier', () => {
    expect(verifikatTextWithSupplier('Faktura från Acme Nordic, mars', inv, 'Acme', 'Acme Nordic')).toBeNull()
    expect(verifikatTextWithSupplier('Faktura från Acme, Acme Nordic tar över', inv, 'Acme', 'Acme Nordic')).toBe(
      'Faktura från Acme Nordic, Acme Nordic tar över',
    )
    expect(verifikatTextWithSupplier('Faktura från Acmeco, mars', inv, 'Acme', 'Rätt AB')).toBeNull()
    expect(verifikatTextWithSupplier('Faktura från Acme Nordic AB, mars', inv, 'Acme Nordic AB', 'Acme')).toBe('Faktura från Acme, mars')
  })

  it('the old name is judged where it stands in the whole text, not in the pieces around the new name', () => {
    // "Acme" glued to "Acme Nordic" has a letter beside it: no name of its own.
    expect(verifikatTextWithSupplier('Faktura från AcmeAcme Nordic', inv, 'Acme', 'Acme Nordic')).toBeNull()
    expect(verifikatTextWithSupplier('Acme, sedan Acme Nordic', inv, 'Acme', 'Acme Nordic')).toBe('Acme Nordic, sedan Acme Nordic')
  })
})

describe('supplierChangeRowRefusal', () => {
  const row = (overrides: Record<string, unknown> = {}) => ({ status: 'registered', ...overrides })

  it('takes an unpaid invoice nobody attested', () => {
    expect(supplierChangeRowRefusal(row())).toBeNull()
    expect(supplierChangeRowRefusal(row({ status: 'overdue' }))).toBeNull()
  })

  it('refuses a credit note, a självfaktura, anything paid or settled, an attest and a bank tick', () => {
    expect(supplierChangeRowRefusal(row({ is_credit_note: true }))).toBe('credit_note')
    expect(supplierChangeRowRefusal(row({ is_self_billed: true }))).toBe('self_billed')
    for (const status of ['paid', 'partially_paid', 'credited', 'reversed', 'disputed']) {
      expect(supplierChangeRowRefusal(row({ status }))).toBe('not_unpaid')
    }
    expect(supplierChangeRowRefusal(row({ paid_amount: 100 }))).toBe('not_unpaid')
    expect(supplierChangeRowRefusal(row({ status: 'approved' }))).toBe('attested')
    expect(supplierChangeRowRefusal(row({ status: 'overdue', approved_at: '2026-03-03T08:00:00Z' }))).toBe('attested')
    expect(supplierChangeRowRefusal(row({ bank_entered_at: '2026-03-04T08:00:00Z' }))).toBe('payment_under_way')
  })
})

describe('changeSupplierInvoiceSupplier', () => {
  it('moves an unbooked invoice in one call to the database, holding the invoice as it was read, and writes nothing itself', async () => {
    const { outcome, writes, mock, moveArgs } = run(tables())
    expect(await outcome).toEqual({
      ok: true,
      data: { supplier_invoice_id: 'si-1', supplier_id: RIGHT, previous_supplier_id: WRONG, changed: true, corrected_journal_entry_id: null },
    })
    expect(moveArgs()).toEqual({
      p_company_id: COMPANY,
      p_supplier_invoice_id: 'si-1',
      p_user_id: 'user-1',
      p_from_supplier_id: WRONG,
      p_to_supplier_id: RIGHT,
      // Every payment fact the row carries, as read: a payment, credit or
      // bank match that lands after the checks makes the move refuse.
      p_expected: AS_READ,
      p_old_description: null,
      p_new_description: null,
    })
    // Nothing through the request's own client: no write and no call.
    expect(writes).toEqual([])
    expect(mock.findCall(MOVE_RPC, 'rpc')).toBeUndefined()
    expect(correctJournalEntryMetadata).not.toHaveBeenCalled()
  })

  it('a booked invoice moves with its new verifikat text and the text it was worked out from, the rättelse rules read first', async () => {
    const { outcome, writes, moveArgs } = run(booked(), { answer: { data: { ok: true, corrected_journal_entry_id: 'je-1' } } })
    expect(await outcome).toMatchObject({ ok: true, data: { changed: true, corrected_journal_entry_id: 'je-1' } })
    expect(moveArgs()).toMatchObject({
      p_expected: { ...AS_READ, registration_journal_entry_id: 'je-1' },
      p_old_description: BOOKED_TEXT,
      p_new_description: 'Leverantörsfaktura F-2041, Rätt Leverantör AB (ankomstnr 7)',
    })
    expect(writes).toEqual([])
    // Only the preview runs here: the rättelse itself runs inside the move.
    expect(vi.mocked(correctJournalEntryMetadata).mock.calls.map(([, id, input, options]) => [id, input, options])).toEqual([
      ['je-1', { description: 'Leverantörsfaktura F-2041, Rätt Leverantör AB (ankomstnr 7)' }, { dryRun: true }],
    ])
  })

  it('a booked invoice whose text needs no correction still moves through the period check, with the text judged to need none', async () => {
    const { outcome, moveArgs } = run(booked('Leasing mars'))
    expect(await outcome).toMatchObject({ ok: true, data: { changed: true, corrected_journal_entry_id: null } })
    expect(moveArgs()).toMatchObject({ p_old_description: 'Leasing mars', p_new_description: null })
    // The preview says the same for a text that names no supplier and one that already reads right.
    const preview = await run(booked('Leasing mars'), { dryRun: true }).outcome
    expect(preview).toMatchObject({ ok: true, dryRun: true, preview: { corrects_verifikat: false } })
    expect(preview.ok && preview.dryRun ? String(preview.preview.will) : '').toContain('no verifikat text changes')
  })

  it.each([
    ['its text names no supplier', 'Leasing mars', [supplier(WRONG, 'Fel Leverantör AB'), supplier(RIGHT, 'Rätt Leverantör AB')]],
    ['the two cards have one name', 'Leverantörsfaktura F-2041, Acme AB (ankomstnr 7)', [supplier(WRONG, 'Acme AB'), supplier(RIGHT, 'Acme AB')]],
  ])('past a lock a booked invoice keeps its supplier also when %s: the preview refuses and nothing is called', async (_label, description, suppliers) => {
    vi.mocked(correctJournalEntryMetadata).mockResolvedValueOnce({
      ok: false,
      code: 'JOURNAL_RATTELSE_PERIOD_LOCKED',
      details: { reason: 'period_is_closed' },
    })
    const rows = booked(description)
    rows.suppliers = suppliers
    const { outcome, writes, moveArgs } = run(rows)
    expect(await outcome).toEqual({ ok: false, code: 'SI_CHANGE_SUPPLIER_PERIOD_LOCKED', details: { reason: 'period_is_closed' } })
    expect(writes).toEqual([])
    expect(moveArgs()).toBeUndefined()
    // The rättelse's own rules, asked with no change to make.
    expect(vi.mocked(correctJournalEntryMetadata).mock.calls.map(([, id, input, options]) => [id, input, options])).toEqual([
      ['je-1', {}, { dryRun: true }],
    ])
  })

  it('a dry run says what moves and the new text, and calls nothing', async () => {
    const { outcome, writes, moveArgs } = run(booked(), { dryRun: true })
    expect(await outcome).toMatchObject({
      ok: true,
      dryRun: true,
      preview: {
        from: { id: WRONG, name: 'Fel Leverantör AB' },
        to: { id: RIGHT, name: 'Rätt Leverantör AB' },
        corrects_verifikat: true,
        new_verifikat_text: 'Leverantörsfaktura F-2041, Rätt Leverantör AB (ankomstnr 7)',
      },
    })
    expect(writes).toEqual([])
    expect(moveArgs()).toBeUndefined()
    expect(vi.mocked(correctJournalEntryMetadata).mock.calls.every(([, , , options]) => options?.dryRun === true)).toBe(true)
  })

  // What landed between these checks and the move's lock: the move refuses it
  // under the lock and nothing moves.
  it.each([
    ['a change to the invoice since it was read', { ok: false, code: 'SI_CHANGE_SUPPLIER_CONFLICT', details: { reason: 'race' } }],
    ['a verifikat text corrected since it was read', { ok: false, code: 'SI_CHANGE_SUPPLIER_CONFLICT', details: { reason: 'verifikat_text' } }],
    ['a payment row', { ok: false, code: 'SI_CHANGE_SUPPLIER_NOT_UNPAID', details: { reason: 'payments' } }],
    ['an approval of the round', { ok: false, code: 'SI_CHANGE_SUPPLIER_ATTESTED', details: { reason: 'approval_in_round' } }],
    ['a payment file', { ok: false, code: 'SI_CHANGE_SUPPLIER_PAYMENT_UNDER_WAY', details: { reason: 'payment_file', batch_id: 'b-1' } }],
    ['a bank payment', { ok: false, code: 'SI_CHANGE_SUPPLIER_PAYMENT_UNDER_WAY', details: { reason: 'bank_payment', payment_order_id: 'po-1' } }],
    ['an archived new supplier', { ok: false, code: 'SUPPLIER_NOT_FOUND', details: { supplier_id: RIGHT } }],
  ])('%s that the move finds under its lock is its refusal', async (_label, refusal) => {
    const { outcome, writes } = run(tables(), { answer: { data: refusal } })
    expect(await outcome).toEqual(refusal)
    expect(writes).toEqual([])
  })

  it('a live invoice of the new supplier under the number, registered after the checks, is named', async () => {
    const rows = tables()
    const { outcome } = run(rows, {
      // Registered after the checks read the new supplier's numbers: the
      // move's unique index refuses, and the read after it names the holder.
      answer: () => {
        rows.supplier_invoices.push(invoice({ id: 'si-9', supplier_id: RIGHT, status: 'registered' }))
        return { data: { ok: false, code: 'SI_CHANGE_SUPPLIER_DUPLICATE_NUMBER' } }
      },
    })
    expect(await outcome).toMatchObject({
      ok: false,
      code: 'SI_CHANGE_SUPPLIER_DUPLICATE_NUMBER',
      details: { existing: expect.objectContaining({ id: 'si-9' }) },
    })
  })

  it('a rättelse the period refuses inside the move takes the whole move back: the way is a credit', async () => {
    const { outcome, writes } = run(booked(), {
      answer: { error: { code: 'P0001', message: 'Bokföringen är låst t.o.m. 2026-03-31: använd rättelseverifikat (storno).' } },
    })
    expect(await outcome).toMatchObject({ ok: false, code: 'SI_CHANGE_SUPPLIER_PERIOD_LOCKED' })
    expect(writes).toEqual([])
  })

  it('a deadlock or serialization failure is the race it is: nothing moved, read again and retry', async () => {
    for (const code of ['40P01', '40001']) {
      const { outcome } = run(booked(), { answer: { error: { code, message: 'deadlock detected' } } })
      expect(await outcome).toEqual({ ok: false, code: 'SI_CHANGE_SUPPLIER_CONFLICT', details: { reason: 'race' } })
    }
  })

  it('a move the database cannot run yet is a failure to retry, logged, never a success', async () => {
    // Code deployed before its migration meets no such function.
    const error = vi.fn()
    const { outcome } = run(booked(), {
      answer: { error: { code: 'PGRST202', message: 'Could not find the function public.change_supplier_invoice_supplier' } },
      logError: error,
    })
    expect(await outcome).toEqual({ ok: false, code: 'TRANSIENT_ERROR' })
    expect(error).toHaveBeenCalledWith('supplier invoice supplier change failed', expect.any(Error), expect.objectContaining({ pgCode: 'PGRST202' }))
    // A person the function does not find keeping the books is refused as such, booked or not.
    for (const rows of [tables(), booked()]) {
      const refused = await run(rows, { answer: { error: { code: '42501', message: 'unauthorized: no write role in company' } } }).outcome
      expect(refused).toEqual({ ok: false, code: 'FORBIDDEN' })
    }
  })

  it('on a booked invoice only the rättelse\'s own refusals are read as the rättelse\'s: any other error is a failure', async () => {
    // A card removed between the checks and the write: no rättelse refused anything.
    const { outcome } = run(booked(), {
      answer: { error: { code: '23503', message: 'insert or update on table "supplier_invoices" violates foreign key constraint' } },
    })
    expect(await outcome).toMatchObject({ ok: false, code: 'UNKNOWN_ERROR' })
    // A storno'd verifikat: the rättelse's sentence rides along.
    const stornoed = await run(booked(), {
      answer: { error: { code: 'P0001', message: 'Verifikationen är redan rättad med storno i en senare period. Rätta det rättade verifikatet i stället.' } },
    }).outcome
    expect(stornoed).toMatchObject({ ok: false, code: 'JOURNAL_RATTELSE_REFUSED' })
  })

  it('a supplier that cannot be read is the read error, never a supplier that does not exist', async () => {
    const writes: Write[] = []
    const mock = createRowsMockSupabase(tables(), writes)
    mock.setTable('suppliers', { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } })
    const serviceMock = createTableMockSupabase({})
    service.client = serviceMock.supabase
    const outcome = await changeSupplierInvoiceSupplier(
      { supabase: mock.supabase as unknown as SupabaseClient, companyId: COMPANY, userId: 'user-1', log },
      'si-1',
      RIGHT,
    )
    expect(outcome).toMatchObject({ ok: false, code: 'UNKNOWN_ERROR' })
    expect(writes).toEqual([])
    expect(serviceMock.findCall(MOVE_RPC, 'rpc')).toBeUndefined()
  })

  it('is a no-op on the supplier it has', async () => {
    const rows = tables({ supplier_invoices: [invoice({ supplier_id: RIGHT })] })
    const { outcome, writes, moveArgs } = run(rows)
    expect(await outcome).toMatchObject({ ok: true, data: { changed: false, supplier_id: RIGHT } })
    expect(writes).toEqual([])
    expect(moveArgs()).toBeUndefined()
  })

  it.each([
    ['an attested invoice', { supplier_invoices: [invoice({ status: 'approved', approved_at: '2026-03-03T08:00:00Z' })] }, 'SI_CHANGE_SUPPLIER_ATTESTED'],
    ['the first approval of two', { supplier_invoice_attestations: [{ company_id: COMPANY, supplier_invoice_id: 'si-1', user_id: 'u-2', decision: 'approved', decided_at: '2026-03-03T08:00:00Z' }] }, 'SI_CHANGE_SUPPLIER_ATTESTED'],
    ['a payment row', { supplier_invoice_payments: [{ id: 'p-1', company_id: COMPANY, supplier_invoice_id: 'si-1' }] }, 'SI_CHANGE_SUPPLIER_NOT_UNPAID'],
    ['a payment file', { supplier_payment_batch_items: [{ company_id: COMPANY, supplier_invoice_id: 'si-1', batch: { id: 'b-1', status: 'created', created_at: '2026-03-03T08:00:00Z' } }] }, 'SI_CHANGE_SUPPLIER_PAYMENT_UNDER_WAY'],
    ['the bank tick', { supplier_invoices: [invoice({ bank_entered_at: '2026-03-04T08:00:00Z' })] }, 'SI_CHANGE_SUPPLIER_PAYMENT_UNDER_WAY'],
    ['a credit note', { supplier_invoices: [invoice({ is_credit_note: true, status: 'credited' })] }, 'SI_CHANGE_SUPPLIER_CREDIT_NOTE'],
    ['a självfaktura', { supplier_invoices: [invoice({ is_self_billed: true })] }, 'SI_SELF_BILL_IMMUTABLE'],
    ['a supplier of another kind', { suppliers: [supplier(WRONG, 'Fel AB'), supplier(RIGHT, 'Right GmbH', 'eu_business')] }, 'SI_CHANGE_SUPPLIER_OTHER_KIND'],
    ['an archived supplier', { suppliers: [supplier(WRONG, 'Fel AB'), supplier(RIGHT, 'Rätt AB', 'swedish_business', { archived_at: '2026-01-01' })] }, 'SUPPLIER_NOT_FOUND'],
    ['a live invoice of the new supplier under the number', { supplier_invoices: [invoice(), invoice({ id: 'si-9', supplier_id: RIGHT, status: 'registered' })] }, 'SI_CHANGE_SUPPLIER_DUPLICATE_NUMBER'],
  ])('refuses %s before the move and calls nothing', async (_label, overrides, code) => {
    const { outcome, writes, moveArgs } = run(tables(overrides as Partial<Record<string, Record<string, unknown>[]>>))
    expect(await outcome).toMatchObject({ ok: false, code })
    expect(writes).toEqual([])
    expect(moveArgs()).toBeUndefined()
  })

  it('a credited invoice of the new supplier under the number holds no slot: the move goes ahead', async () => {
    const { outcome } = run(tables({ supplier_invoices: [invoice(), invoice({ id: 'si-9', supplier_id: RIGHT, status: 'credited' })] }))
    expect(await outcome).toMatchObject({ ok: true, data: { changed: true } })
  })

  it('an invoice of another company is not found', async () => {
    const { outcome, moveArgs } = run(tables({ supplier_invoices: [invoice({ company_id: 'company-2' })] }))
    expect(await outcome).toEqual({ ok: false, code: 'SI_NOT_FOUND' })
    expect(moveArgs()).toBeUndefined()
  })
})
