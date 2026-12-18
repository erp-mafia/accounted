/**
 * A supplier invoice without rows has no registration to book. The
 * registration verifikat books the cost and the moms from the invoice's rows
 * and the skuld on 2440 by their balance, so without rows it is one 2440
 * line of 0 that the engine refuses as unbalanced. The Bokför step refuses
 * it with SI_BOOK_NO_ROWS before anything is built or posted: the step
 * itself, its dry run (the kontering on the invoice), and every door that
 * books the registration before a payment (registration-first.ts).
 *
 * The real Bokför step, registration builder, posting port and engine run
 * here; only the reads around them are stubbed.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase, makeSupplierInvoice } from '@/tests/helpers'

const { mockStanding, mockCheckPeriodLock } = vi.hoisted(() => ({
  mockStanding: vi.fn(),
  mockCheckPeriodLock: vi.fn(),
}))
vi.mock('@/lib/supplier-invoices/standing-registration', () => ({
  findStandingRegistration: (...args: unknown[]) => mockStanding(...args),
}))
vi.mock('@/lib/api/v1/check-period-lock', () => ({
  checkPeriodLock: (...args: unknown[]) => mockCheckPeriodLock(...args),
}))
vi.mock('@/lib/bookkeeping/booking-period', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/booking-period')>()),
  fiscalPeriodForBooking: vi.fn().mockResolvedValue('fp-1'),
  fiscalPeriodForPreview: vi.fn().mockResolvedValue('fp-1'),
  checkBookingPeriod: vi.fn().mockResolvedValue({ locked: false }),
  withOpenedFiscalYear: vi.fn(async (_supabase: unknown, _companyId: unknown, entry: unknown) => entry),
}))
// The real engine, watched: a refusal before it is reached never calls it.
vi.mock('@/lib/bookkeeping/engine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/bookkeeping/engine')>()
  return { ...actual, createJournalEntry: vi.fn(actual.createJournalEntry) }
})

import { createJournalEntry } from '@/lib/bookkeeping/engine'
import { bookSupplierInvoice } from '../book-service'
import { readSupplierInvoiceBookingLines } from '../booking-lines'
import { planRegistrationBeforeSettlement } from '../registration-first'

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
let db: ReturnType<typeof createQueuedMockSupabase>
const ctx = () => ({ supabase: db.supabase as never, companyId: 'company-1', userId: 'user-1', log: log as never })
const SI = 'si-1'
const WRITES = new Set(['insert', 'update', 'upsert', 'delete'])

/** bookSupplierInvoice's reads: the invoice with its rows and supplier, then the method. */
function bookStepReads(items: unknown[]) {
  db.enqueue({
    data: {
      ...makeSupplierInvoice({ id: SI, invoice_date: '2026-11-02', due_date: '2026-12-02', status: 'overdue' }),
      items,
      supplier: { id: 'supplier-1', name: 'Leverantören AB', supplier_type: 'swedish_business' },
    },
  })
  db.enqueue({ data: { accounting_method: 'accrual' } })
}

const ROW = {
  id: 'item-1',
  description: 'Konsulttjänst',
  quantity: 1,
  unit: 'st',
  unit_price: 8000,
  line_total: 8000,
  account_number: '6550',
  vat_rate: 0.25,
  vat_amount: 2000,
}

beforeEach(() => {
  vi.clearAllMocks()
  db = createQueuedMockSupabase()
  mockStanding.mockResolvedValue(null)
  mockCheckPeriodLock.mockResolvedValue({ locked: false, fiscal_period_id: 'fp-1' })
})

describe('the Bokför step stops on a failed read of the invoice', () => {
  it('answers SI_BOOK_FAILED, not "not found", and posts nothing', async () => {
    db.enqueue({ data: null, error: { message: 'canceling statement due to statement timeout', code: '57014' } })

    const outcome = await bookSupplierInvoice(ctx(), SI)

    expect(outcome).toMatchObject({ ok: false, code: 'SI_BOOK_FAILED', error: { code: '57014' } })
    expect(vi.mocked(createJournalEntry)).not.toHaveBeenCalled()
    expect(db.calls.filter((c) => WRITES.has(c.method))).toEqual([])
  })
})

describe('the Bokför step refuses a supplier invoice without rows', () => {
  it('refuses the booking with SI_BOOK_NO_ROWS and never reaches the engine', async () => {
    bookStepReads([])

    const outcome = await bookSupplierInvoice(ctx(), SI)

    expect(outcome).toMatchObject({ ok: false, code: 'SI_BOOK_NO_ROWS', details: { reason: 'no_rows' } })
    expect(vi.mocked(createJournalEntry)).not.toHaveBeenCalled()
    expect(db.calls.filter((c) => WRITES.has(c.method))).toEqual([])
  })

  it('refuses its dry run too, instead of previewing a 2440 line of 0', async () => {
    bookStepReads([])

    const outcome = await bookSupplierInvoice(ctx(), SI, { dryRun: true })

    expect(outcome).toMatchObject({ ok: false, code: 'SI_BOOK_NO_ROWS' })
  })

  it('asks nothing of an invoice with a row: the registration previews its lines', async () => {
    bookStepReads([ROW])

    const outcome = await bookSupplierInvoice(ctx(), SI, { dryRun: true })

    expect(outcome).toMatchObject({ ok: true, dryRun: true })
    const lines = (outcome as unknown as { preview: { journal_entry: { lines: Array<{ account_number: string; debit_amount: number; credit_amount: number }> } } })
      .preview.journal_entry.lines
    expect(lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])).toEqual([
      ['6550', 8000, 0],
      ['2641', 2000, 0],
      ['2440', 0, 10000],
    ])
  })

  it('the kontering on the invoice says why it books nothing, in the refusal\'s words', async () => {
    db.enqueue({ data: { id: SI, registration_journal_entry_id: null, payment_journal_entry_id: null } })
    db.enqueue({ data: { accounting_method: 'accrual' } })
    bookStepReads([])

    const read = await readSupplierInvoiceBookingLines(ctx(), SI)

    expect(read).toMatchObject({ ok: true, view: { state: 'none', code: 'SI_BOOK_NO_ROWS' } })
    const view = (read as { view: { message_sv: string; message_en: string } }).view
    expect(view.message_sv).toContain('saknar rader')
    expect(view.message_en).toContain('has no rows')
  })

  it('a payment of a deferring company\'s unbooked invoice is refused with it before anything is written', async () => {
    db.enqueue({ data: { accounting_method: 'accrual', defer_invoice_booking: true } })
    bookStepReads([])

    const plan = await planRegistrationBeforeSettlement(
      ctx(),
      { id: SI, registration_journal_entry_id: null, is_credit_note: false },
      { settlementDate: '2026-12-10' },
    )

    expect(plan).toMatchObject({
      ok: false,
      code: 'SI_BOOK_NO_ROWS',
      details: { registration_first: true, supplier_invoice_id: SI },
    })
    expect(vi.mocked(createJournalEntry)).not.toHaveBeenCalled()
    expect(db.calls.filter((c) => WRITES.has(c.method))).toEqual([])
  })
})
