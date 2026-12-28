/**
 * creditInvoice, the credit every door runs (lib/invoices/credit-invoice.ts).
 *
 * The v1 and MCP credits used to copy the original's items without the
 * ROT/RUT and periodisering fields, credit a credit note, number a
 * self-billed original after its id, and flip the original to 'credited'
 * before the verifikat existed. These pin the one implementation: the
 * reversal mirrors the original (Cr 1513 + Cr 1510 customer share, 29xx,
 * override accounts), a credit note is refused, and nothing is written or
 * flipped unless the verifikat can be posted.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRowsMockSupabase, createTableMockSupabase } from '@/tests/helpers'
import { eventBus } from '@/lib/events'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import type { Logger } from '@/lib/logger'

const mocks = vi.hoisted(() => ({
  checkPeriodLock: vi.fn(),
  createJournalEntry: vi.fn(),
  findFiscalPeriod: vi.fn(),
  cancelSchedulesForSource: vi.fn(),
  renderInvoicePdfBuffer: vi.fn(),
  uploadDocument: vi.fn(),
  recordManualInvoiceDelivery: vi.fn(),
}))

// Nothing stands unlinked in these tests: unlinked-verifikat.test.ts covers the check itself.
vi.mock('@/lib/invoices/unlinked-verifikat', () => ({ unlinkedVerifikatRefusal: vi.fn(async () => null) }))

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
vi.mock('@/lib/invoices/render-invoice-pdf', () => ({
  renderInvoicePdfBuffer: mocks.renderInvoicePdfBuffer,
}))
vi.mock('@/lib/core/documents/document-service', () => ({
  uploadDocument: mocks.uploadDocument,
}))
vi.mock('@/lib/invoices/invoice-deliveries', () => ({
  recordManualInvoiceDelivery: mocks.recordManualInvoiceDelivery,
}))
vi.mock('@/lib/collections/forward-hook', () => ({
  scheduleCollectionForwardDrain: vi.fn(),
}))

import { creditInvoice, creditNoteRefusal, issueCreditNoteDraft } from '../credit-invoice'
import { buildCreditNoteFields } from '../build-credit-note'
import { buildCreditNoteItem } from '../build-credit-note-item'
import type { CompanySettings, CreditNote, Invoice, InvoiceItem } from '@/types'

const log: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => log }

const COMPANY_ID = 'company-1'
const USER_ID = 'user-1'
const ORIGINAL_ID = 'original-1'
const CREDIT_ID = 'credit-1'

const SETTINGS = {
  company_id: COMPANY_ID,
  company_name: 'Test AB',
  accounting_method: 'accrual',
  entity_type: 'aktiebolag',
}

// 10 000 kr arbete + 25 % moms = 12 500; ROT 30 % of the labour incl. moms
// is 3 750, Skatteverket's share (1513); the customer owes 8 750 (1510).
const ROT_ITEM = {
  id: 'item-1',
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
  revenue_account: '3041',
  article_id: null,
  deduction_type: 'rot',
  deduction_amount: 3750,
  labor_hours: 10,
  work_type: 'bygg',
  accrual_period_start: null,
  accrual_period_end: null,
  accrual_balance_account: null,
  dimensions: {},
} as unknown as InvoiceItem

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
  subtotal: 10000,
  subtotal_sek: 10000,
  vat_amount: 2500,
  vat_amount_sek: 2500,
  total: 12500,
  total_sek: 12500,
  vat_treatment: 'standard_25',
  vat_rate: 25,
  moms_ruta: '05',
  deduction_total: 3750,
  deduction_reclaimed_total: 0,
  journal_entry_id: 'je-original',
  paid_at: null,
  paid_amount: 0,
  default_dimensions: {},
  customer: { id: 'customer-1', name: 'Kund' },
  items: [ROT_ITEM],
} as unknown as Invoice & { items: InvoiceItem[] }

/** The credit note as createCreditNoteDraft writes it, read back. */
function draftOf(original: Invoice & { items: InvoiceItem[] }, overrides: Record<string, unknown> = {}) {
  const ref = original.invoice_number ?? original.external_invoice_number ?? ''
  return {
    id: CREDIT_ID,
    company_id: COMPANY_ID,
    invoice_number: `KR-${ref}`,
    ...buildCreditNoteFields(original, { originalReference: ref, today: '2026-10-13' }),
    status: 'draft',
    document_type: 'invoice',
    journal_entry_id: null,
    customer: original.customer,
    items: original.items.map((item) => buildCreditNoteItem(CREDIT_ID, item)),
    ...overrides,
  }
}

function setup(original: object = ORIGINAL, extra: Record<string, unknown> = {}) {
  const draft = draftOf(original as Invoice & { items: InvoiceItem[] })
  return createTableMockSupabase({
    invoices: [
      { data: original }, // creditInvoice: the original
      { data: null }, // createCreditNoteDraft: no existing credit note
      { data: { id: CREDIT_ID } }, // insert
      { data: null }, // creation_complete
      { data: draft }, // the completed draft
      { data: original }, // issueCreditNoteDraft: the original's booked-ness
      { data: [{ id: CREDIT_ID }] }, // compare-and-set to sent
      { data: [{ id: CREDIT_ID }] }, // journal_entry_id link
      { data: [{ id: ORIGINAL_ID }] }, // original flipped to credited
    ],
    invoice_items: { data: null },
    journal_entries: { data: null },
    company_settings: { data: SETTINGS },
    ...extra,
  })
}

const ctx = (supabase: unknown) => ({ supabase: supabase as never, companyId: COMPANY_ID, userId: USER_ID, log })

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
  mocks.checkPeriodLock.mockResolvedValue({ locked: false, fiscal_period_id: 'fp-1' })
  mocks.findFiscalPeriod.mockResolvedValue('fp-1')
  mocks.createJournalEntry.mockResolvedValue({ id: 'je-credit', voucher_series: 'A', voucher_number: 7 })
  mocks.cancelSchedulesForSource.mockResolvedValue({ cancelled: 0, failedReversals: 0 })
  mocks.renderInvoicePdfBuffer.mockResolvedValue({ buffer: Buffer.from('pdf') })
  mocks.uploadDocument.mockResolvedValue({ id: 'doc-1' })
  mocks.recordManualInvoiceDelivery.mockResolvedValue({ id: 'delivery-1' })
})

describe('creditNoteRefusal', () => {
  it('refuses a credit note: crediting it would reverse the same sale twice', () => {
    expect(creditNoteRefusal({ status: 'sent', vat_treatment: 'standard_25', total: -1250, document_type: 'invoice', credited_invoice_id: 'x', invoice_number: 'KR-1' }))
      .toEqual({ code: 'INVOICE_CREDIT_NOT_INVOICE', details: { reason: 'credit_note' } })
  })

  it.each(['paid', 'sent', 'overdue', 'credited'])(
    'refuses a credit note imported without a link to its original, status %s (accounted#58)',
    (status) => {
      // What an import at a system change wrote: the credit sign on the
      // header, no credited_invoice_id, and before the importer's fix an
      // open-looking status such as 'paid'.
      expect(creditNoteRefusal({ status: status as never, vat_treatment: 'standard_25', total: -9556, document_type: 'invoice', credited_invoice_id: null, invoice_number: '344' }))
        .toEqual({ code: 'INVOICE_CREDIT_NOT_INVOICE', details: { reason: 'credit_note' } })
    },
  )

  it.each([
    [{ status: 'sent', document_type: 'proforma', invoice_number: 'P-1' }, 'INVOICE_CREDIT_NOT_INVOICE'],
    [{ status: 'credited', invoice_number: 'F-1' }, 'INVOICE_CREDIT_ALREADY_CREDITED'],
    [{ status: 'draft', invoice_number: null }, 'INVOICE_CREDIT_NOT_SENT'],
    [{ status: 'partially_paid', invoice_number: 'F-1' }, 'INVOICE_CREDIT_NOT_SENT'],
    [{ status: 'sent', invoice_number: 'F-1', deduction_reclaimed_total: 100 }, 'INVOICE_CREDIT_ROT_RUT_RECLAIMED'],
    [{ status: 'sent', invoice_number: null, external_invoice_number: null }, 'INVOICE_CREDIT_NO_NUMBER'],
  ])('refuses %o with %s', (original, code) => {
    expect(creditNoteRefusal(original as never)?.code).toBe(code)
  })

  it('takes a sent, paid or overdue invoice', () => {
    for (const status of ['sent', 'paid', 'overdue']) {
      expect(creditNoteRefusal({ status: status as never, vat_treatment: 'standard_25', total: 1250, invoice_number: 'F-1' })).toBeNull()
    }
    // A zero total is not a credit note.
    expect(creditNoteRefusal({ status: 'sent', vat_treatment: 'standard_25', total: 0, invoice_number: 'F-1' })).toBeNull()
  })

  it('refuses a registered invoice whose VAT is of only part of the sale, and no other', () => {
    const row = { status: 'sent' as const, vat_treatment: 'standard_25' as const, total: 11250, subtotal: 11000, vat_amount: 250, vat_rate: 25, currency: 'SEK' as const, invoice_number: '1', journal_entry_id: 'je', items: [] }
    expect(creditNoteRefusal(row)?.code).toBe('INVOICE_CREDIT_VAT_SPLIT_UNKNOWN')
    expect(creditNoteRefusal({ ...row, subtotal: 1000, total: 1250 })).toBeNull()
    expect(creditNoteRefusal({ ...row, items: [{ vat_rate: 25 }] })).toBeNull()
    expect(creditNoteRefusal({ ...row, vat_amount: 0, vat_rate: 0, total: 11000 })).toBeNull()
  })

  it('refuses an imported invoice with a row at a foreign VAT rate: its credit note cannot be booked', () => {
    const oss = {
      status: 'paid' as const,
      vat_treatment: 'standard_25' as const,
      total: 119,
      invoice_number: 'F-1',
      items: [
        { line_type: 'text', vat_rate: 0 },
        { line_type: 'product', vat_rate: 19 },
      ],
    }
    expect(creditNoteRefusal(oss)).toEqual({ code: 'INVOICE_BOOKING_FOREIGN_VAT_RATE', details: { vat_rate: 19 } })
    // Under a VAT registration in that country the rate is its own, and the credit note books it back.
    expect(creditNoteRefusal({ ...oss, vat_treatment: 'foreign_registration' })).toBeNull()
    // Swedish rates, 0 % included, are credited as before.
    expect(creditNoteRefusal({ ...oss, items: [{ line_type: 'product', vat_rate: 25 }, { line_type: 'product', vat_rate: 0 }] })).toBeNull()
  })
})

describe('creditInvoice', () => {
  it('mirrors a ROT invoice: Cr 1513 for Skatteverket, Cr 1510 for the customer, the override account debited', async () => {
    const { supabase, calls } = setup()

    const result = await creditInvoice(ctx(supabase), ORIGINAL_ID, { reason: 'Fel pris' })

    expect(result).toMatchObject({ ok: true, creditNoteId: CREDIT_ID, journalEntryId: 'je-credit' })
    // The credit items carry everything the reversal books from.
    const itemsInsert = calls.find((c) => c.table === 'invoice_items' && c.method === 'insert')
    expect(itemsInsert?.args[0]).toEqual([
      expect.objectContaining({
        quantity: -10,
        line_total: -10000,
        revenue_account: '3041',
        deduction_type: 'rot',
        deduction_amount: 3750,
        work_type: 'bygg',
      }),
    ])
    const entry = mocks.createJournalEntry.mock.calls[0][3] as {
      source_type: string
      lines: Array<{ account_number: string; debit_amount: number; credit_amount: number }>
    }
    expect(entry.source_type).toBe('credit_note')
    const byAccount = Object.fromEntries(entry.lines.map((l) => [l.account_number, l]))
    expect(byAccount['3041']).toMatchObject({ debit_amount: 10000, credit_amount: 0 })
    expect(byAccount['2611']).toMatchObject({ debit_amount: 2500, credit_amount: 0 })
    expect(byAccount['1513']).toMatchObject({ debit_amount: 0, credit_amount: 3750 })
    expect(byAccount['1510']).toMatchObject({ debit_amount: 0, credit_amount: 8750 })
    // The original is flipped only after the verifikat exists.
    const updates = calls.filter((c) => c.table === 'invoices' && c.method === 'update').map((c) => c.args[0])
    expect(updates).toContainEqual({ status: 'credited', remaining_amount: 0 })
    // The schedules of a periodised original stop (faktureringsmetoden).
    expect(mocks.cancelSchedulesForSource).toHaveBeenCalledWith(
      expect.anything(),
      COMPANY_ID,
      USER_ID,
      { invoiceId: ORIGINAL_ID },
      expect.objectContaining({ reversalDate: expect.any(String) }),
    )
    // The issued credit note is archived as underlag on its verifikat.
    expect(mocks.uploadDocument).toHaveBeenCalledWith(
      expect.anything(),
      USER_ID,
      COMPANY_ID,
      expect.objectContaining({ type: 'application/pdf' }),
      expect.objectContaining({ journal_entry_id: 'je-credit' }),
    )
  })

  it('reverses a deferred line on its 29xx account', async () => {
    const deferred = {
      ...ORIGINAL,
      deduction_total: 0,
      items: [{
        ...ROT_ITEM,
        revenue_account: null,
        deduction_type: null,
        deduction_amount: 0,
        accrual_period_start: '2026-09-01',
        accrual_period_end: '2027-02-28',
        accrual_balance_account: '2970',
      }],
    }
    const { supabase } = setup(deferred)

    const result = await creditInvoice(ctx(supabase), ORIGINAL_ID, {})

    expect(result.ok).toBe(true)
    const entry = mocks.createJournalEntry.mock.calls[0][3] as {
      lines: Array<{ account_number: string; debit_amount: number }>
    }
    expect(entry.lines.find((l) => l.account_number === '2970')?.debit_amount).toBe(10000)
    expect(entry.lines.some((l) => l.account_number.startsWith('30'))).toBe(false)
  })

  it('turns a rabatt row around: it comes back positive and the verifikat reverses what the original booked (accounted#58)', async () => {
    // 1 000 kr and a -100 kr rabatt at 25 %: the original booked 900 revenue
    // and 225 moms on a 1 125 kr receivable.
    const withRabatt = {
      ...ORIGINAL,
      subtotal: 900,
      subtotal_sek: 900,
      vat_amount: 225,
      vat_amount_sek: 225,
      total: 1125,
      total_sek: 1125,
      deduction_total: 0,
      items: [
        { ...ROT_ITEM, quantity: 1, unit_price: 1000, line_total: 1000, vat_amount: 250, revenue_account: null, deduction_type: null, deduction_amount: 0 },
        { ...ROT_ITEM, id: 'item-2', sort_order: 1, description: 'Rabatt', quantity: 1, unit_price: -100, line_total: -100, vat_amount: -25, revenue_account: null, deduction_type: null, deduction_amount: 0 },
      ],
    }
    const { supabase, calls } = setup(withRabatt)

    const result = await creditInvoice(ctx(supabase), ORIGINAL_ID, {})

    expect(result.ok).toBe(true)
    // The kreditfaktura's rows add up to its own header (-900 / -225).
    const insertedHeader = calls.find((c) => c.table === 'invoices' && c.method === 'insert')?.args[0] as Record<string, number>
    expect(insertedHeader).toMatchObject({ subtotal: -900, vat_amount: -225, total: -1125 })
    const insertedRows = calls.find((c) => c.table === 'invoice_items' && c.method === 'insert')?.args[0] as InvoiceItem[]
    expect(insertedRows.map((row) => [row.quantity, row.unit_price, row.line_total, row.vat_amount])).toEqual([
      [-1, 1000, -1000, -250],
      [-1, -100, 100, 25],
    ])
    // Dr 3001 900, Dr 2611 225, Cr 1510 1 125: not 1 100 / 275 / 1 375.
    const entry = mocks.createJournalEntry.mock.calls[0][3] as {
      lines: Array<{ account_number: string; debit_amount: number; credit_amount: number }>
    }
    expect(entry.lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])).toEqual([
      ['3001', 900, 0],
      ['2611', 225, 0],
      ['1510', 0, 1125],
    ])
  })

  it('numbers a self-billed original KR-<its external number>', async () => {
    const selfBilled = { ...ORIGINAL, invoice_number: null, external_invoice_number: 'SB-77' }
    const { supabase, calls } = setup(selfBilled)

    await creditInvoice(ctx(supabase), ORIGINAL_ID, {})

    const insert = calls.find((c) => c.table === 'invoices' && c.method === 'insert')
    expect(insert?.args[0]).toMatchObject({ invoice_number: 'KR-SB-77', credited_invoice_id: ORIGINAL_ID })
  })

  it('refuses a credit note as the original before anything is written', async () => {
    const { supabase, calls } = setup({ ...ORIGINAL, invoice_number: 'KR-F-1', credited_invoice_id: 'other' })

    const result = await creditInvoice(ctx(supabase), ORIGINAL_ID, {})

    expect(result).toMatchObject({ ok: false, code: 'INVOICE_CREDIT_NOT_INVOICE' })
    expect(calls.filter((c) => c.method === 'insert' || c.method === 'update')).toEqual([])
  })

  it('refuses an imported credit note with no link to its original, before anything is written (accounted#58)', async () => {
    const imported = {
      ...ORIGINAL,
      status: 'paid',
      invoice_number: '344',
      subtotal: -10000,
      subtotal_sek: -10000,
      vat_amount: -2500,
      vat_amount_sek: -2500,
      total: -12500,
      total_sek: -12500,
      deduction_total: 0,
      credited_invoice_id: null,
    }
    const { supabase, calls } = setup(imported)

    const result = await creditInvoice(ctx(supabase), ORIGINAL_ID, {})

    expect(result).toMatchObject({ ok: false, code: 'INVOICE_CREDIT_NOT_INVOICE', details: { reason: 'credit_note' } })
    expect(calls.filter((c) => c.method === 'insert' || c.method === 'update')).toEqual([])
    expect(mocks.createJournalEntry).not.toHaveBeenCalled()
  })

  it.each([
    [{ locked: true, reason: 'period_locked_at_set', fiscal_period_id: 'fp-locked' }, 'period_locked_at_set'],
    [{ locked: true, reason: 'period_is_closed', fiscal_period_id: 'fp-closed' }, 'period_is_closed'],
  ])('refuses before any write when today cannot take the verifikat (%o)', async (verdict, reason) => {
    mocks.checkPeriodLock.mockResolvedValue(verdict)
    const { supabase, calls } = setup()

    const result = await creditInvoice(ctx(supabase), ORIGINAL_ID, {})

    expect(result).toMatchObject({ ok: false, code: 'INVOICE_CREDIT_PERIOD_LOCKED', details: { reason } })
    expect(calls.filter((c) => c.method === 'insert' || c.method === 'update')).toEqual([])
    expect(mocks.createJournalEntry).not.toHaveBeenCalled()
  })

  // No fiscal year for today is no lock: it answered INVOICE_CREDIT_PERIOD_LOCKED
  // ("Bokföringen är låst för dagens datum"). It is answered as every issue
  // door answers a date no fiscal year covers, with the date and the year to
  // create (a credit note is dated today, so another date is no way on).
  it('refuses a day no fiscal year covers with INVOICE_BOOK_NO_FISCAL_PERIOD, naming the date, before any write', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2027-01-07T09:00:00Z'))
    try {
      mocks.checkPeriodLock.mockResolvedValue({ locked: false, reason: 'no_fiscal_period' })
      const { supabase, calls } = setup()

      const result = await creditInvoice(ctx(supabase), ORIGINAL_ID, {})

      expect(result).toEqual({
        ok: false,
        code: 'INVOICE_BOOK_NO_FISCAL_PERIOD',
        details: { invoiceDate: '2027-01-07' },
        messageSv:
          'Det finns inget räkenskapsår som täcker fakturadatumet 2027-01-07. Skapa räkenskapsåret under Inställningar → Bokföring och skatt → Räkenskapsår och försök igen. Är företagets första räkenskapsår kortare än tolv månader kan du i stället förlänga det där, till högst 18 månader.',
        messageEn:
          'No fiscal year covers the invoice date 2027-01-07. Create the fiscal year under Settings → Bookkeeping and tax → Fiscal years and try again. If the company\'s first fiscal year is shorter than twelve months, you can extend it there instead, to at most 18 months.',
      })
      expect(mocks.checkPeriodLock).toHaveBeenCalledWith(expect.anything(), COMPANY_ID, '2027-01-07')
      expect(calls.filter((c) => c.method === 'insert' || c.method === 'update')).toEqual([])
      expect(mocks.createJournalEntry).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the draft and leaves the original untouched when the verifikat is refused', async () => {
    mocks.createJournalEntry.mockRejectedValue(new Error('Period locked'))
    const { supabase, calls } = setup(ORIGINAL, {
      invoices: [
        { data: ORIGINAL },
        { data: null },
        { data: { id: CREDIT_ID } },
        { data: null },
        { data: draftOf(ORIGINAL) },
        { data: ORIGINAL },
        { data: [{ id: CREDIT_ID }] }, // compare-and-set to sent
        { data: [{ id: CREDIT_ID }] }, // restored to draft
      ],
    })

    const result = await creditInvoice(ctx(supabase), ORIGINAL_ID, {})

    expect(result).toMatchObject({
      ok: false,
      code: 'INVOICE_CREDIT_ISSUE_INCOMPLETE',
      details: { failure_steps: ['journal_entry'] },
    })
    expect(result).not.toHaveProperty('postedIds')
    const updates = calls.filter((c) => c.table === 'invoices' && c.method === 'update').map((c) => c.args[0])
    expect(updates).toContainEqual({ status: 'sent' })
    expect(updates).toContainEqual({ status: 'draft' })
    expect(updates).not.toContainEqual(expect.objectContaining({ status: 'credited' }))
  })

  it('reuses the kept draft on a retry instead of creating a second credit note', async () => {
    const draft = draftOf(ORIGINAL, { invoice_date: '2026-10-13' })
    const { supabase, calls } = createTableMockSupabase({
      invoices: [
        { data: ORIGINAL },
        { data: draft }, // the existing credit note
        { data: ORIGINAL },
        { data: [{ id: CREDIT_ID }] },
        { data: [{ id: CREDIT_ID }] },
        { data: [{ id: ORIGINAL_ID }] },
      ],
      journal_entries: { data: null },
      company_settings: { data: SETTINGS },
    })

    const result = await creditInvoice(ctx(supabase), ORIGINAL_ID, {})

    expect(result).toMatchObject({ ok: true, creditNoteId: CREDIT_ID })
    expect(calls.some((c) => c.table === 'invoices' && c.method === 'insert')).toBe(false)
  })

  it('refuses to credit again after an undo: the undone credit note keeps its number and is never reopened', async () => {
    // Kontantmetoden, unpaid: the undone credit note has no verifikat, the
    // shape a cancelled draft is reopened from.
    const undone = draftOf(ORIGINAL, { status: 'cancelled', credit_undone_at: '2026-11-27T10:00:00Z' })
    const { supabase, payloads } = createTableMockSupabase({
      invoices: [{ data: ORIGINAL }, { data: undone }],
      journal_entries: { data: null },
      company_settings: { data: { ...SETTINGS, accounting_method: 'cash' } },
    })

    const result = await creditInvoice(ctx(supabase), ORIGINAL_ID, {})

    expect(result).toMatchObject({ ok: false, code: 'INVOICE_CREDIT_UNDONE_BEFORE' })
    expect(payloads('invoices', 'update')).toEqual([])
    expect(payloads('invoices', 'insert')).toEqual([])
  })

  it('refuses when a concurrent credit won the number and that credit note was undone since', async () => {
    const undone = draftOf(ORIGINAL, { status: 'cancelled', credit_undone_at: '2026-11-27T10:00:00Z' })
    const { supabase, payloads } = createTableMockSupabase({
      invoices: [
        { data: ORIGINAL },
        { data: null }, // no credit note when the draft request looked
        { error: { code: '23505', message: 'duplicate key value violates unique constraint' } }, // insert
        { data: undone }, // the note that holds the number
      ],
      journal_entries: { data: null },
      company_settings: { data: SETTINGS },
    })

    const result = await creditInvoice(ctx(supabase), ORIGINAL_ID, {})

    expect(result).toMatchObject({ ok: false, code: 'INVOICE_CREDIT_UNDONE_BEFORE' })
    expect(payloads('invoices', 'update')).toEqual([])
  })

  it('reports a verifikat that posted before a later step failed with its ids (repair)', async () => {
    const { supabase } = setup(ORIGINAL, {
      invoices: [
        { data: ORIGINAL },
        { data: null },
        { data: { id: CREDIT_ID } },
        { data: null },
        { data: draftOf(ORIGINAL) },
        { data: ORIGINAL },
        { data: [{ id: CREDIT_ID }] }, // compare-and-set to sent
        { data: [] }, // journal_entry_id link matched nothing
      ],
    })

    const result = await creditInvoice(ctx(supabase), ORIGINAL_ID, {})

    expect(result).toMatchObject({
      ok: false,
      code: 'INVOICE_CREDIT_REPAIR_REQUIRED',
      postedIds: { credit_note_id: CREDIT_ID, original_invoice_id: ORIGINAL_ID, journal_entry_id: 'je-credit' },
    })
  })

  it('credits an unpaid kontantmetod invoice without a verifikat and without a period check', async () => {
    mocks.checkPeriodLock.mockResolvedValue({ locked: true, reason: 'period_is_closed' })
    const unpaid = { ...ORIGINAL, journal_entry_id: null, paid_at: null, paid_amount: 0 }
    const { supabase } = setup(unpaid, { company_settings: { data: { ...SETTINGS, accounting_method: 'cash' } } })

    const result = await creditInvoice(ctx(supabase), ORIGINAL_ID, {})

    expect(result).toMatchObject({ ok: true, journalEntryId: null })
    expect(mocks.checkPeriodLock).not.toHaveBeenCalled()
    expect(mocks.createJournalEntry).not.toHaveBeenCalled()
  })

  it('dry run: the would-be credit note, nothing written, no personnummer ciphertext', async () => {
    const withPn = { ...ORIGINAL, deduction_personnummer_encrypted: 'cipher', deduction_personnummer_last4: '1234', deduction_buyers: [{ personnummer_encrypted: 'cipher' }] }
    const { supabase, calls } = setup(withPn)

    const result = await creditInvoice(ctx(supabase), ORIGINAL_ID, {}, { dryRun: true })

    expect(result.ok && result.dryRun).toBe(true)
    if (!result.ok || !result.dryRun) return
    expect(result.preview).toMatchObject({
      invoice_number: 'KR-F-1042',
      total: -12500,
      deduction_total: 3750,
      would_create_journal_entry: true,
      items: [expect.objectContaining({ deduction_type: 'rot', revenue_account: '3041' })],
    })
    expect(JSON.stringify(result.preview)).not.toContain('cipher')
    expect(calls.filter((c) => c.method === 'insert' || c.method === 'update')).toEqual([])
  })
})

// accounted#45: faktureringsmetoden with defer_invoice_booking sends invoices
// without a verifikat. Crediting one that was never booked books the
// original first (the Bokför step, its own date) and then the credit, both
// balanced, in that order; a refusal there refuses the credit before
// anything is written.
describe('creditInvoice: a deferred original that was never booked', () => {
  const PLAIN_ITEM = {
    ...ROT_ITEM,
    revenue_account: null,
    deduction_type: null,
    deduction_amount: 0,
    labor_hours: null,
    work_type: null,
  } as unknown as InvoiceItem
  const UNBOOKED = {
    ...ORIGINAL,
    journal_entry_id: null,
    deduction_total: 0,
    items: [PLAIN_ITEM],
  } as unknown as Invoice & { items: InvoiceItem[] }
  const DEFERRED_SETTINGS = { ...SETTINGS, defer_invoice_booking: true }

  type Line = { account_number: string; debit_amount: number; credit_amount: number }
  type EntryInput = { source_type: string; source_id: string; entry_date: string; description: string; lines: Line[] }

  function setupDeferred(original: object = UNBOOKED, extra: Parameters<typeof createTableMockSupabase>[0] = {}, creditDate?: string) {
    const draft = draftOf(original as Invoice & { items: InvoiceItem[] }, creditDate ? { invoice_date: creditDate } : {})
    return createTableMockSupabase({
      invoices: [
        { data: original }, // creditInvoice: the original
        { data: original }, // the Bokför step's dry run: the original
        { data: null }, // createCreditNoteDraft: no existing credit note
        { data: { id: CREDIT_ID } }, // insert
        { data: null }, // creation_complete
        { data: draft }, // the completed draft
        { data: original }, // issueCreditNoteDraft: the original's booked-ness
        { data: [{ id: CREDIT_ID }] }, // compare-and-set to sent
        { data: original }, // the Bokför step: the original
        { data: { ...original, journal_entry_id: 'je-original' } }, // its CAS link
        { data: [{ id: CREDIT_ID }] }, // credit journal_entry_id link
        { data: [{ id: ORIGINAL_ID }] }, // original flipped to credited
      ],
      invoice_items: { data: null },
      journal_entries: [
        { data: null }, // no credit verifikat yet
        { data: { voucher_series: 'A', voucher_number: 6 } }, // the original's new verifikat
      ],
      company_settings: { data: DEFERRED_SETTINGS },
      ...extra,
    })
  }

  const totals = (lines: Line[]) => ({
    debit: Math.round(lines.reduce((sum, l) => sum + l.debit_amount, 0) * 100) / 100,
    credit: Math.round(lines.reduce((sum, l) => sum + l.credit_amount, 0) * 100) / 100,
  })

  beforeEach(() => {
    mocks.createJournalEntry
      .mockResolvedValueOnce({ id: 'je-original', voucher_series: 'A', voucher_number: 6 })
      .mockResolvedValueOnce({ id: 'je-credit', voucher_series: 'A', voucher_number: 7 })
  })

  it('books the original on its own date, then the mirrored credit: two balanced verifikat in that order', async () => {
    const { supabase } = setupDeferred()

    const result = await creditInvoice(ctx(supabase), ORIGINAL_ID, {})

    expect(result).toMatchObject({
      ok: true,
      creditNoteId: CREDIT_ID,
      journalEntryId: 'je-credit',
      originalJournalEntryId: 'je-original',
    })
    expect(mocks.createJournalEntry).toHaveBeenCalledTimes(2)
    const original = mocks.createJournalEntry.mock.calls[0][3] as EntryInput
    const credit = mocks.createJournalEntry.mock.calls[1][3] as EntryInput

    expect(original).toMatchObject({ source_type: 'invoice_created', source_id: ORIGINAL_ID, entry_date: '2026-09-01' })
    expect(credit).toMatchObject({ source_type: 'credit_note', source_id: CREDIT_ID })
    expect(credit.description).toContain('avser verifikation A-6')

    expect(totals(original.lines)).toEqual({ debit: 12500, credit: 12500 })
    expect(totals(credit.lines)).toEqual({ debit: 12500, credit: 12500 })
    const net = (lines: Line[], account: string) =>
      lines.filter((l) => l.account_number === account).reduce((sum, l) => sum + l.debit_amount - l.credit_amount, 0)
    // The credit is the exact mirror of the original, account by account.
    const accounts = [...new Set([...original.lines, ...credit.lines].map((l) => l.account_number))]
    expect(accounts.length).toBeGreaterThanOrEqual(3)
    for (const account of accounts) {
      expect(net(original.lines, account) + net(credit.lines, account)).toBe(0)
    }
    expect(net(original.lines, '1510')).toBe(12500)
    expect(net(original.lines, '2611')).toBe(-2500)
    expect(original.lines.some((l) => l.account_number.startsWith('30') && l.credit_amount === 10000)).toBe(true)
  })

  it('refuses before any write when the original\'s date is in a closed period', async () => {
    mocks.checkPeriodLock.mockImplementation(async (_supabase: unknown, _company: string, date: string) =>
      date === '2026-09-01'
        ? { locked: true, reason: 'period_is_closed', fiscal_period_id: 'fp-old' }
        : { locked: false, fiscal_period_id: 'fp-1' },
    )
    const { supabase, calls } = setupDeferred()

    const result = await creditInvoice(ctx(supabase), ORIGINAL_ID, {})

    expect(result).toMatchObject({
      ok: false,
      code: 'INVOICE_CREDIT_ORIGINAL_PERIOD_LOCKED',
      details: { original_invoice_id: ORIGINAL_ID, reason: 'period_is_closed', invoice_date: '2026-09-01' },
    })
    expect(calls.filter((c) => c.method === 'insert' || c.method === 'update')).toEqual([])
    expect(mocks.createJournalEntry).not.toHaveBeenCalled()
  })

  it('refuses before any write when no fiscal year covers the original\'s date', async () => {
    mocks.findFiscalPeriod.mockImplementation(async (_supabase: unknown, _company: string, date: string) =>
      date === '2026-09-01' ? null : 'fp-1',
    )
    const { supabase, calls } = setupDeferred()

    const result = await creditInvoice(ctx(supabase), ORIGINAL_ID, {})

    expect(result).toMatchObject({
      ok: false,
      code: 'INVOICE_CREDIT_ORIGINAL_BOOK_FAILED',
      details: { original_invoice_id: ORIGINAL_ID, original_booking_code: 'INVOICE_BOOK_NO_FISCAL_PERIOD' },
    })
    expect(calls.filter((c) => c.method === 'insert' || c.method === 'update')).toEqual([])
    expect(mocks.createJournalEntry).not.toHaveBeenCalled()
  })

  describe("in a year not recorded yet, for the invoicing role's key", () => {
    const JANUARY = { ...UNBOOKED, invoice_date: '2027-01-04' } as unknown as Invoice & { items: InvoiceItem[] }
    const credit = (supabase: unknown, options?: { dryRun: boolean }) =>
      runWithActor({ type: 'api_key', label: 'Nyckel', userId: USER_ID }, () => creditInvoice(ctx(supabase), ORIGINAL_ID, {}, options))

    /** The books hold 2026 until an insert lands; the lookups answer from what is recorded. */
    function books(role: string) {
      const years: Record<string, unknown>[] = [
        { id: 'fy-2026', company_id: COMPANY_ID, period_start: '2026-01-01', period_end: '2026-12-31', is_closed: false },
      ]
      const yearOf = (date: string) => years.find((y) => String(y.period_start) <= date && date <= String(y.period_end))
      mocks.findFiscalPeriod.mockImplementation(async (_db: unknown, _company: string, date: string) => yearOf(date)?.id ?? null)
      mocks.checkPeriodLock.mockImplementation(async (_db: unknown, _company: string, date: string) =>
        yearOf(date) ? { locked: false, fiscal_period_id: yearOf(date)?.id } : { locked: false, reason: 'no_fiscal_period' },
      )
      const { supabase, calls } = setupDeferred(JANUARY, {
        companies: { data: { entity_type: 'aktiebolag' } },
        company_members: { data: { role } },
        fiscal_periods: (chain: { method: string; args: unknown[] }[]) => {
          const inserted = chain.find((c) => c.method === 'insert')?.args[0] as Record<string, unknown> | undefined
          if (inserted) {
            years.push({ id: 'fy-2027', is_closed: false, ...inserted })
            return { data: years[years.length - 1] }
          }
          const holds = (year: Record<string, unknown>) =>
            chain.every(({ method, args: [column, value] }) => {
              const cell = String(year[String(column)])
              if (method === 'eq') return cell === String(value)
              if (method === 'lte') return cell <= String(value)
              return method !== 'gte' || cell >= String(value)
            })
          return { data: years.filter(holds) }
        },
      }, '2027-01-10')
      const inserts = () => calls.filter((c) => c.table === 'fiscal_periods' && c.method === 'insert').map((c) => c.args[0])
      return { supabase, calls, inserts }
    }

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-01-10T10:00:00Z') })
    })
    afterEach(() => {
      vi.useRealTimers()
    })

    it('books the original and the credit in the year the credit opens', async () => {
      const { supabase, inserts } = books('invoicer')
      expect(await credit(supabase)).toMatchObject({ ok: true, journalEntryId: 'je-credit', originalJournalEntryId: 'je-original' })
      expect(inserts()).toMatchObject([{ user_id: USER_ID, period_start: '2027-01-01', period_end: '2027-12-31' }])
      expect(mocks.createJournalEntry.mock.calls.map((call) => call[3].fiscal_period_id)).toEqual(['fy-2027', 'fy-2027'])
    })

    it('names the year in the dry run and creates nothing', async () => {
      const { supabase, calls } = books('invoicer')
      expect(await credit(supabase, { dryRun: true })).toMatchObject({
        ok: true,
        dryRun: true,
        preview: { original_journal_entry: { entry_date: '2027-01-04', opens_fiscal_year: { start: '2027-01-01', end: '2027-12-31' } } },
      })
      expect(calls.filter((c) => c.method === 'insert' || c.method === 'update')).toEqual([])
    })

    it('is refused before any write for someone who only reads the books', async () => {
      const { supabase, calls } = books('viewer')
      expect(await credit(supabase)).toMatchObject({ ok: false, code: 'INVOICE_BOOK_NO_FISCAL_PERIOD' })
      expect(calls.filter((c) => c.method === 'insert' || c.method === 'update')).toEqual([])
    })
  })

  it('dry run: says the original books first and previews its verifikat, writing nothing', async () => {
    const { supabase, calls } = setupDeferred()

    const result = await creditInvoice(ctx(supabase), ORIGINAL_ID, {}, { dryRun: true })

    expect(result.ok && result.dryRun).toBe(true)
    if (!result.ok || !result.dryRun) return
    expect(result.preview).toMatchObject({
      would_create_journal_entry: true,
      would_book_original_first: true,
      original_journal_entry: expect.objectContaining({ entry_date: '2026-09-01' }),
    })
    expect(calls.filter((c) => c.method === 'insert' || c.method === 'update')).toEqual([])
    expect(mocks.createJournalEntry).not.toHaveBeenCalled()
  })

  it('keeps the original booked and reports it when the credit then fails, the draft back for a retry', async () => {
    mocks.createJournalEntry.mockReset()
    mocks.createJournalEntry
      .mockResolvedValueOnce({ id: 'je-original', voucher_series: 'A', voucher_number: 6 })
      .mockRejectedValueOnce(new Error('Period locked'))
    const { supabase, calls } = setupDeferred()

    const result = await creditInvoice(ctx(supabase), ORIGINAL_ID, {})

    expect(result).toMatchObject({
      ok: false,
      code: 'INVOICE_CREDIT_ISSUE_INCOMPLETE',
      postedIds: { credit_note_id: CREDIT_ID, original_invoice_id: ORIGINAL_ID, original_journal_entry_id: 'je-original' },
    })
    const updates = calls.filter((c) => c.table === 'invoices' && c.method === 'update').map((c) => c.args[0])
    expect(updates).toContainEqual({ status: 'draft' })
    expect(updates).not.toContainEqual(expect.objectContaining({ status: 'credited' }))
  })

  it('books nothing first where the company books at issue: the unlinked original is reversed as before', async () => {
    mocks.createJournalEntry.mockReset()
    mocks.createJournalEntry.mockResolvedValue({ id: 'je-credit', voucher_series: 'A', voucher_number: 7 })
    const { supabase } = setup(UNBOOKED)

    const result = await creditInvoice(ctx(supabase), ORIGINAL_ID, {})

    expect(result).toMatchObject({ ok: true, journalEntryId: 'je-credit' })
    expect(result).not.toHaveProperty('originalJournalEntryId')
    expect(mocks.createJournalEntry).toHaveBeenCalledOnce()
    expect((mocks.createJournalEntry.mock.calls[0][3] as EntryInput).source_type).toBe('credit_note')
  })
})

// The issue step behind the dashboard's Markera som skickad: a credit-note
// draft is made on the day it is credited, with no check of that day's year,
// so the issue is where a missing year shows. It answered 500
// INVOICE_CREDIT_ISSUE_INCOMPLETE ("Försök igen"), which could not help.
describe('issueCreditNoteDraft on a date no open fiscal year covers', () => {
  const issue = (supabase: unknown, invoiceDate: string) =>
    issueCreditNoteDraft({
      supabase: supabase as never,
      companyId: COMPANY_ID,
      userId: USER_ID,
      creditNote: draftOf(ORIGINAL, { invoice_date: invoiceDate, due_date: invoiceDate }) as unknown as CreditNote,
      settings: SETTINGS as unknown as CompanySettings,
      log,
      recordDelivery: true,
    })

  const issueSupabase = () =>
    createTableMockSupabase({
      invoices: [
        { data: ORIGINAL }, // the original's booked-ness
        { data: [{ id: CREDIT_ID }] }, // compare-and-set to sent
        { data: [{ id: CREDIT_ID }] }, // restored to draft
      ],
      journal_entries: { data: null },
    })

  it('answers INVOICE_BOOK_NO_FISCAL_PERIOD naming the date, and puts the draft back', async () => {
    mocks.findFiscalPeriod.mockResolvedValue(null)
    mocks.checkPeriodLock.mockResolvedValue({ locked: false, reason: 'no_fiscal_period' })
    const { supabase, calls } = issueSupabase()

    const result = await issue(supabase, '2027-01-07')

    expect(result).toMatchObject({
      ok: false,
      code: 'INVOICE_BOOK_NO_FISCAL_PERIOD',
      details: { invoiceDate: '2027-01-07' },
      messageSv:
        'Det finns inget räkenskapsår som täcker fakturadatumet 2027-01-07. Skapa räkenskapsåret under Inställningar → Bokföring och skatt → Räkenskapsår och försök igen. Är företagets första räkenskapsår kortare än tolv månader kan du i stället förlänga det där, till högst 18 månader.',
      messageEn:
        'No fiscal year covers the invoice date 2027-01-07. Create the fiscal year under Settings → Bookkeeping and tax → Fiscal years and try again. If the company\'s first fiscal year is shorter than twelve months, you can extend it there instead, to at most 18 months.',
      journalEntryId: null,
    })
    expect(mocks.checkPeriodLock).toHaveBeenCalledWith(expect.anything(), COMPANY_ID, '2027-01-07')
    const updates = calls.filter((c) => c.table === 'invoices' && c.method === 'update').map((c) => c.args[0])
    expect(updates).toEqual([{ status: 'sent' }, { status: 'draft' }])
    expect(mocks.createJournalEntry).not.toHaveBeenCalled()
    expect(mocks.uploadDocument).not.toHaveBeenCalled()
    expect(mocks.recordManualInvoiceDelivery).not.toHaveBeenCalled()
  })

  it('answers PERIOD_LOCKED for a date in a closed year, and puts the draft back', async () => {
    mocks.findFiscalPeriod.mockResolvedValue(null)
    mocks.checkPeriodLock.mockResolvedValue({ locked: true, reason: 'period_is_closed', fiscal_period_id: 'fp-2025' })
    const { supabase, calls } = issueSupabase()

    const result = await issue(supabase, '2025-12-30')

    expect(result).toMatchObject({
      ok: false,
      code: 'PERIOD_LOCKED',
      details: { reason: 'period_is_closed', fiscal_period_id: 'fp-2025', invoice_date: '2025-12-30' },
    })
    expect(result).not.toHaveProperty('messageSv')
    const updates = calls.filter((c) => c.table === 'invoices' && c.method === 'update').map((c) => c.args[0])
    expect(updates).toEqual([{ status: 'sent' }, { status: 'draft' }])
  })

  // The date is the person's to fix only on a draft: a credit note the
  // restore did not put back keeps the server's failure, as an invoice does.
  it('keeps INVOICE_CREDIT_ISSUE_INCOMPLETE when the draft could not be put back', async () => {
    mocks.findFiscalPeriod.mockResolvedValue(null)
    mocks.checkPeriodLock.mockResolvedValue({ locked: false, reason: 'no_fiscal_period' })
    const { supabase } = createTableMockSupabase({
      invoices: [
        { data: ORIGINAL }, // the original's booked-ness
        { data: [{ id: CREDIT_ID }] }, // compare-and-set to sent
        { data: null, error: { message: 'connection reset' } }, // the restore to draft fails
      ],
      journal_entries: { data: null },
    })

    const result = await issue(supabase, '2027-01-07')

    expect(result).toMatchObject({
      ok: false,
      code: 'INVOICE_CREDIT_ISSUE_INCOMPLETE',
      details: { failure_steps: ['journal_entry'] },
    })
    expect(result).not.toHaveProperty('messageSv')
  })
})
