/**
 * Byt leverantör on an invoice registered on the wrong supplier: what the
 * row, the reads and the verifikat decide. The rättelse RPC itself runs on
 * real Postgres in tests/pg/change-supplier.pg.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createRowsMockSupabase } from '@/tests/helpers'

vi.mock('@/lib/core/bookkeeping/journal-entry-corrections', () => ({
  correctJournalEntryMetadata: vi.fn(async (_ctx: unknown, _id: string, _input: unknown, options?: { dryRun?: boolean }) =>
    options?.dryRun ? { ok: true, dryRun: true, preview: { changed: true } } : { ok: true, data: { rattelse_id: 'log-1' } },
  ),
}))

import { correctJournalEntryMetadata } from '@/lib/core/bookkeeping/journal-entry-corrections'
import { changeSupplierInvoiceSupplier, verifikatTextWithSupplier } from '../change-supplier'
import { supplierChangeRowRefusal } from '../change-supplier-rules'

const COMPANY = 'company-1'
const WRONG = 'supplier-wrong'
const RIGHT = 'supplier-right'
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

type Write = { table: string; method: string; row: unknown }

/** The invoice row's patch when `write` is an update of it, else null. */
const invoicePatch = (write: Write) =>
  write.table === 'supplier_invoices' && write.method === 'update' ? (write.row as Record<string, unknown>) : null

/** An update of the invoice answers the row it matched, as `.update().select('id')` does: no test passes on a row it never got. */
const matchedRow = (write: Write) => (invoicePatch(write) ? { data: [{ id: 'si-1' }], error: null } : undefined)

function run(rows: Record<string, Record<string, unknown>[]>, options: { dryRun?: boolean } = {}) {
  const writes: Write[] = []
  const mock = createRowsMockSupabase(rows, writes, { answerWrite: matchedRow })
  const outcome = changeSupplierInvoiceSupplier(
    { supabase: mock.supabase as unknown as SupabaseClient, companyId: COMPANY, userId: 'user-1', log },
    'si-1',
    RIGHT,
    options,
  )
  return { outcome, writes, mock }
}

const MOVE = { table: 'supplier_invoices', method: 'update', row: { supplier_id: RIGHT } }
const MOVE_BACK = { table: 'supplier_invoices', method: 'update', row: { supplier_id: WRONG } }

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
  it('moves an unbooked invoice, guarded on what it read, and touches no verifikat', async () => {
    const { outcome, writes, mock } = run(tables())
    expect(await outcome).toEqual({
      ok: true,
      data: { supplier_invoice_id: 'si-1', supplier_id: RIGHT, previous_supplier_id: WRONG, changed: true, corrected_journal_entry_id: null },
    })
    expect(writes).toEqual([{ table: 'supplier_invoices', method: 'update', row: { supplier_id: RIGHT } }])
    const guards = mock.findCalls('supplier_invoices', 'is').concat(mock.findCalls('supplier_invoices', 'eq'))
    // Every payment fact the row carries, as read: a payment, credit or bank
    // match that lands after the checks makes the move match no row.
    expect(guards).toEqual(
      expect.arrayContaining([
        ['supplier_id', WRONG],
        ['status', 'registered'],
        ['paid_amount', 0],
        ['remaining_amount', 1250],
        ['paid_at', null],
        ['payment_journal_entry_id', null],
        ['transaction_id', null],
        ['approved_at', null],
        ['bank_entered_at', null],
        ['registration_journal_entry_id', null],
      ]),
    )
    expect(correctJournalEntryMetadata).not.toHaveBeenCalled()
  })

  it.each([
    ['its text names no supplier', 'Leasing mars', [supplier(WRONG, 'Fel Leverantör AB'), supplier(RIGHT, 'Rätt Leverantör AB')]],
    ['the two cards have one name', 'Leverantörsfaktura F-2041, Acme AB (ankomstnr 7)', [supplier(WRONG, 'Acme AB'), supplier(RIGHT, 'Acme AB')]],
  ])('past a lock a booked invoice keeps its supplier also when %s: nothing to correct, the period still decides', async (_label, description, suppliers) => {
    vi.mocked(correctJournalEntryMetadata).mockResolvedValueOnce({
      ok: false,
      code: 'JOURNAL_RATTELSE_PERIOD_LOCKED',
      details: { reason: 'period_is_closed' },
    })
    const rows = tables({
      supplier_invoices: [invoice({ registration_journal_entry_id: 'je-1' })],
      suppliers,
      journal_entries: [{ id: 'je-1', company_id: COMPANY, description }],
    })
    const { outcome, writes } = run(rows)
    expect(await outcome).toEqual({ ok: false, code: 'SI_CHANGE_SUPPLIER_PERIOD_LOCKED', details: { reason: 'period_is_closed' } })
    expect(writes).toEqual([])
    // The rättelse's own rules, asked with no change to make.
    expect(vi.mocked(correctJournalEntryMetadata).mock.calls.map(([, id, input, options]) => [id, input, options])).toEqual([
      ['je-1', {}, { dryRun: true }],
    ])
  })

  it('in an open period a booked invoice whose text names no supplier moves, and its verifikat stays as it is', async () => {
    const rows = tables({
      supplier_invoices: [invoice({ registration_journal_entry_id: 'je-1' })],
      journal_entries: [{ id: 'je-1', company_id: COMPANY, description: 'Leasing mars' }],
    })
    const { outcome, writes } = run(rows)
    expect(await outcome).toMatchObject({ ok: true, data: { changed: true, corrected_journal_entry_id: null } })
    expect(writes).toEqual([MOVE])
    expect(vi.mocked(correctJournalEntryMetadata).mock.calls.map(([, id, input, options]) => [id, input, options?.dryRun ?? false])).toEqual([
      ['je-1', {}, true],
    ])
    // The preview says the same for a text that names no supplier and one that already reads right.
    const preview = await run(rows, { dryRun: true }).outcome
    expect(preview).toMatchObject({ ok: true, dryRun: true, preview: { corrects_verifikat: false } })
    expect(preview.ok && preview.dryRun ? String(preview.preview.will) : '').toContain('no verifikat text changes')
  })

  it('a move that matches no row is the race it is: nothing corrected, nothing put back', async () => {
    const rows = tables({
      supplier_invoices: [invoice({ registration_journal_entry_id: 'je-1' })],
      journal_entries: [{ id: 'je-1', company_id: COMPANY, description: 'Leverantörsfaktura F-2041, Fel Leverantör AB (ankomstnr 7)' }],
    })
    const writes: Write[] = []
    const mock = createRowsMockSupabase(rows, writes, { answerWrite: (write) => (invoicePatch(write) ? { data: [], error: null } : undefined) })
    const outcome = await changeSupplierInvoiceSupplier(
      { supabase: mock.supabase as unknown as SupabaseClient, companyId: COMPANY, userId: 'user-1', log },
      'si-1',
      RIGHT,
    )
    expect(outcome).toEqual({ ok: false, code: 'SI_CHANGE_SUPPLIER_CONFLICT', details: { reason: 'race' } })
    expect(writes).toEqual([MOVE])
    // Only the preview ran: no rättelse after a move that did not happen.
    expect(vi.mocked(correctJournalEntryMetadata).mock.calls.every(([, , , options]) => options?.dryRun === true)).toBe(true)
  })

  it('a supplier that cannot be read is the read error, never a supplier that does not exist', async () => {
    const writes: Write[] = []
    const mock = createRowsMockSupabase(tables(), writes, { answerWrite: matchedRow })
    mock.setTable('suppliers', { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } })
    const outcome = await changeSupplierInvoiceSupplier(
      { supabase: mock.supabase as unknown as SupabaseClient, companyId: COMPANY, userId: 'user-1', log },
      'si-1',
      RIGHT,
    )
    expect(outcome).toMatchObject({ ok: false, code: 'UNKNOWN_ERROR' })
    expect(writes).toEqual([])
  })

  it('a booked invoice gets its verifikat text corrected inline after the move', async () => {
    const rows = tables({
      supplier_invoices: [invoice({ registration_journal_entry_id: 'je-1' })],
      journal_entries: [{ id: 'je-1', company_id: COMPANY, description: 'Leverantörsfaktura F-2041, Fel Leverantör AB (ankomstnr 7)' }],
    })
    const { outcome, writes } = run(rows)
    expect(await outcome).toMatchObject({ ok: true, data: { changed: true, corrected_journal_entry_id: 'je-1' } })
    expect(writes).toEqual([{ table: 'supplier_invoices', method: 'update', row: { supplier_id: RIGHT } }])
    const calls = vi.mocked(correctJournalEntryMetadata).mock.calls
    // First the rules as reads (the preview), then the rättelse itself.
    expect(calls.map(([, id, input, options]) => [id, input, options?.dryRun ?? false])).toEqual([
      ['je-1', { description: 'Leverantörsfaktura F-2041, Rätt Leverantör AB (ankomstnr 7)' }, true],
      ['je-1', { description: 'Leverantörsfaktura F-2041, Rätt Leverantör AB (ankomstnr 7)' }, false],
    ])
  })

  it('a dry run says what moves and the new text, and writes nothing', async () => {
    const rows = tables({
      supplier_invoices: [invoice({ registration_journal_entry_id: 'je-1' })],
      journal_entries: [{ id: 'je-1', company_id: COMPANY, description: 'Leverantörsfaktura F-2041, Fel Leverantör AB (ankomstnr 7)' }],
    })
    const { outcome, writes } = run(rows, { dryRun: true })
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
    expect(vi.mocked(correctJournalEntryMetadata).mock.calls.every(([, , , options]) => options?.dryRun === true)).toBe(true)
  })

  it('past a lock the period refuses the rättelse: nothing moves, and the way is a credit', async () => {
    vi.mocked(correctJournalEntryMetadata).mockResolvedValueOnce({
      ok: false,
      code: 'JOURNAL_RATTELSE_PERIOD_LOCKED',
      details: { reason: 'company_lock_date_covers' },
    })
    const rows = tables({
      supplier_invoices: [invoice({ registration_journal_entry_id: 'je-1' })],
      journal_entries: [{ id: 'je-1', company_id: COMPANY, description: 'Leverantörsfaktura F-2041, Fel Leverantör AB (ankomstnr 7)' }],
    })
    const { outcome, writes } = run(rows)
    expect(await outcome).toEqual({ ok: false, code: 'SI_CHANGE_SUPPLIER_PERIOD_LOCKED', details: { reason: 'company_lock_date_covers' } })
    expect(writes).toEqual([])
  })

  it('a rättelse refused at commit puts the old supplier back', async () => {
    vi.mocked(correctJournalEntryMetadata)
      .mockResolvedValueOnce({ ok: true, dryRun: true, preview: {} })
      .mockResolvedValueOnce({ ok: false, code: 'JOURNAL_RATTELSE_PERIOD_LOCKED' })
    const rows = tables({
      supplier_invoices: [invoice({ registration_journal_entry_id: 'je-1' })],
      journal_entries: [{ id: 'je-1', company_id: COMPANY, description: 'Leverantörsfaktura F-2041, Fel Leverantör AB (ankomstnr 7)' }],
    })
    const { outcome, writes } = run(rows)
    expect(await outcome).toMatchObject({ ok: false, code: 'SI_CHANGE_SUPPLIER_PERIOD_LOCKED' })
    expect(writes).toEqual([
      { table: 'supplier_invoices', method: 'update', row: { supplier_id: RIGHT } },
      { table: 'supplier_invoices', method: 'update', row: { supplier_id: WRONG } },
    ])
  })

  it('an approval given while the invoice moved puts the old supplier back and refuses', async () => {
    const rows = tables()
    const writes: { table: string; method: string; row: unknown }[] = []
    const record = writes.push.bind(writes)
    writes.push = (...items) => {
      // The first of two approvals lands between the checks and the move: approved_at stays null.
      if (items.some((w) => (w.row as { supplier_id?: string }).supplier_id === RIGHT)) {
        rows.supplier_invoice_attestations.push({
          company_id: COMPANY,
          supplier_invoice_id: 'si-1',
          user_id: 'u-2',
          decision: 'approved',
          decided_at: '2026-03-03T08:00:00Z',
        })
      }
      return record(...items)
    }
    const mock = createRowsMockSupabase(rows, writes, { answerWrite: matchedRow })
    const outcome = await changeSupplierInvoiceSupplier(
      { supabase: mock.supabase as unknown as SupabaseClient, companyId: COMPANY, userId: 'user-1', log },
      'si-1',
      RIGHT,
    )
    expect(outcome).toMatchObject({ ok: false, code: 'SI_CHANGE_SUPPLIER_ATTESTED', details: { reason: 'approval_in_round' } })
    expect([...writes]).toEqual([
      { table: 'supplier_invoices', method: 'update', row: { supplier_id: RIGHT } },
      { table: 'supplier_invoices', method: 'update', row: { supplier_id: WRONG } },
    ])
    expect(correctJournalEntryMetadata).not.toHaveBeenCalled()
  })

  // What the row cannot show, committed while the invoice moved: each was
  // made out to the old supplier. The approval is stamped after the move's
  // own updated_at, as an attest that takes the invoice lock once the move's
  // transaction began is: timestamps decide nothing.
  it.each([
    ['a payment row', 'supplier_invoice_payments', { id: 'p-1', company_id: COMPANY, supplier_invoice_id: 'si-1' }, 'SI_CHANGE_SUPPLIER_NOT_UNPAID'],
    [
      'a payment file',
      'supplier_payment_batch_items',
      { company_id: COMPANY, supplier_invoice_id: 'si-1', batch: { id: 'b-1', status: 'created', created_at: '2026-03-03T08:00:00Z' } },
      'SI_CHANGE_SUPPLIER_PAYMENT_UNDER_WAY',
    ],
    [
      'an approval stamped after the move',
      'supplier_invoice_attestations',
      { company_id: COMPANY, supplier_invoice_id: 'si-1', user_id: 'u-2', decision: 'approved', decided_at: '2026-03-03T08:00:00.500Z' },
      'SI_CHANGE_SUPPLIER_ATTESTED',
    ],
  ])('%s that lands while the invoice moves puts the old supplier back and refuses', async (_label, table, row, code) => {
    const rows = tables()
    const writes: { table: string; method: string; row: unknown }[] = []
    const mock = createRowsMockSupabase(rows, writes, {
      answerWrite: (write) => {
        if (invoicePatch(write)?.supplier_id !== RIGHT) return matchedRow(write)
        rows[table]!.push(row)
        return { data: [{ id: 'si-1', updated_at: '2026-03-03T08:00:00.000Z' }], error: null }
      },
    })
    const outcome = await changeSupplierInvoiceSupplier(
      { supabase: mock.supabase as unknown as SupabaseClient, companyId: COMPANY, userId: 'user-1', log },
      'si-1',
      RIGHT,
    )
    expect(outcome).toMatchObject({ ok: false, code })
    expect(writes).toEqual([MOVE, MOVE_BACK])
    expect(correctJournalEntryMetadata).not.toHaveBeenCalled()
  })

  const refusedRattelse = (rows: Record<string, Record<string, unknown>[]>) => {
    rows.supplier_invoices = [invoice({ registration_journal_entry_id: 'je-1' })]
    rows.journal_entries = [{ id: 'je-1', company_id: COMPANY, description: 'Leverantörsfaktura F-2041, Fel Leverantör AB (ankomstnr 7)' }]
    vi.mocked(correctJournalEntryMetadata)
      .mockResolvedValueOnce({ ok: true, dryRun: true, preview: {} })
      .mockResolvedValueOnce({ ok: false, code: 'JOURNAL_RATTELSE_PERIOD_LOCKED' })
  }
  const landedApproval = (rows: Record<string, Record<string, unknown>[]>) => {
    // Seen by the read after the move only: added once the move is made.
    rows.__approval_after_move = [{ company_id: COMPANY, supplier_invoice_id: 'si-1', user_id: 'u-2', decision: 'approved', decided_at: '2026-03-03T08:00:00Z' }]
  }
  // Another registration took the number on the old supplier meanwhile.
  const failedBack = () => ({ data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint' } })
  // The stored row as another write leaves it: a new object, as a later read returns one.
  const storedAs = (rows: Record<string, Record<string, unknown>[]>, supplierId: string) => {
    rows.supplier_invoices![0] = { ...rows.supplier_invoices![0], supplier_id: supplierId }
  }
  // Another change moved the invoice on before the move back.
  const nothingBack = (rows: Record<string, Record<string, unknown>[]>) => {
    storedAs(rows, 'supplier-third')
    return { data: [], error: null }
  }

  it.each([
    ['fails after a refused rättelse', refusedRattelse, failedBack, 'je-1', 'SI_CHANGE_SUPPLIER_PERIOD_LOCKED', RIGHT, 'move_back_failed'],
    ['fails after an approval that landed', landedApproval, failedBack, null, 'SI_CHANGE_SUPPLIER_ATTESTED', RIGHT, 'move_back_failed'],
    ['matches no row after a refused rättelse', refusedRattelse, nothingBack, 'je-1', 'SI_CHANGE_SUPPLIER_PERIOD_LOCKED', 'supplier-third', 'move_back_matched_nothing'],
  ])(
    'a move back that %s answers the partial change where the invoice stands, never the refusal, and logs the ids',
    async (_label, setup, back, journalEntryId, refused, standsOn, reason) => {
      const rows = tables()
      setup(rows)
      const writes: Write[] = []
      const mock = createRowsMockSupabase(rows, writes, {
        answerWrite: (write) => {
          const patch = invoicePatch(write)
          if (patch?.supplier_id === RIGHT) {
            storedAs(rows, RIGHT)
            rows.supplier_invoice_attestations!.push(...(rows.__approval_after_move ?? []))
            return matchedRow(write)
          }
          return patch?.supplier_id === WRONG ? back(rows) : undefined
        },
      })
      const error = vi.fn()
      const outcome = await changeSupplierInvoiceSupplier(
        { supabase: mock.supabase as unknown as SupabaseClient, companyId: COMPANY, userId: 'user-1', log: { ...(log as object), error } as never },
        'si-1',
        RIGHT,
      )
      expect(outcome).toEqual({
        ok: false,
        code: 'SI_CHANGE_SUPPLIER_PARTIAL',
        // A staged approval lands in failed_partial with the moved invoice.
        partialPostedIds: { supplier_invoice_id: 'si-1' },
        details: { supplier_invoice_id: 'si-1', supplier_id: standsOn, previous_supplier_id: WRONG, journal_entry_id: journalEntryId, refused, reason },
      })
      expect(writes).toEqual([MOVE, MOVE_BACK])
      expect(error).toHaveBeenCalledWith(
        expect.stringContaining('moving the invoice back'),
        reason === 'move_back_failed' ? expect.anything() : undefined,
        expect.objectContaining({ supplierInvoiceId: 'si-1', journalEntryId, fromSupplierId: WRONG, toSupplierId: RIGHT, standsOnSupplierId: standsOn }),
      )
    },
  )

  it('is a no-op on the supplier it has', async () => {
    const rows = tables({ supplier_invoices: [invoice({ supplier_id: RIGHT })] })
    const { outcome, writes } = run(rows)
    expect(await outcome).toMatchObject({ ok: true, data: { changed: false, supplier_id: RIGHT } })
    expect(writes).toEqual([])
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
  ])('refuses %s and writes nothing', async (_label, overrides, code) => {
    const { outcome, writes } = run(tables(overrides as Partial<Record<string, Record<string, unknown>[]>>))
    expect(await outcome).toMatchObject({ ok: false, code })
    expect(writes).toEqual([])
  })

  it('a credited invoice of the new supplier under the number holds no slot: the move goes ahead', async () => {
    const { outcome } = run(tables({ supplier_invoices: [invoice(), invoice({ id: 'si-9', supplier_id: RIGHT, status: 'credited' })] }))
    expect(await outcome).toMatchObject({ ok: true, data: { changed: true } })
  })

  it('an invoice of another company is not found', async () => {
    const { outcome } = run(tables({ supplier_invoices: [invoice({ company_id: 'company-2' })] }))
    expect(await outcome).toEqual({ ok: false, code: 'SI_NOT_FOUND' })
  })
})
