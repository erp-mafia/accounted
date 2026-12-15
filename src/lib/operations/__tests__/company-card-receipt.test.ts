/**
 * A receipt the company's own card paid is filed in Underlag, once: with
 * what was read off it, the card said as the way it was paid, and never a
 * second item for a receipt that has its place already.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'
import type { ReceiptReadingKept } from '@/lib/expenses/employee-expense-reports'

const packageMock = vi.fn()
vi.mock('@/lib/modules/package-gate', () => ({ packageStartRefusal: (...args: unknown[]) => packageMock(...args) }))
const twinMock = vi.fn()
vi.mock('@/lib/documents/queued-inbox-item', () => ({ hasQueuedOrBookedTwin: (...args: unknown[]) => twinMock(...args) }))

import { cardReceiptReading, fileCompanyCardReceipt, keptReadingAsExtraction } from '../company-card-receipt'

const mock = createQueuedMockSupabase()
const client = mock.supabase as unknown as SupabaseClient
const log = { warn: vi.fn(), error: vi.fn() }
const args = { companyId: 'company-1', userId: 'user-1', reportId: 'report-1' }

const reading: ReceiptReadingKept = {
  supplier: { name: 'Clas Ohlson AB', vatNumber: 'SE556035865401', address: 'Insjön' },
  invoice: { invoiceDate: '2026-12-07', currency: 'SEK' },
  totals: { total: 349, vatAmount: 69.8 },
  merchantCategory: null,
  legibility: 'good',
}
const report = (over: Record<string, unknown> = {}) => ({
  document_id: 'doc-1',
  reading,
  stated_amount_sek: null,
  decision_reason: 'company_card',
  ...over,
})
const receipt = (over: Record<string, unknown> = {}) => ({ id: 'doc-1', journal_entry_id: null, sha256_hash: 'abc', ...over })
/** The reads in their order: the report, its document, the items on it; then the insert's answer. */
const answers = (...data: unknown[]) => data.forEach((value) => mock.enqueue({ data: value }))
const serviceMock = createQueuedMockSupabase()
const run = () => fileCompanyCardReceipt(client, serviceMock.supabase as unknown as SupabaseClient, args, log)

describe('cardReceiptReading', () => {
  it('carries what was read, says the card paid it, and is a whole reading', () => {
    expect(cardReceiptReading(reading, null)).toMatchObject({
      documentKind: 'receipt',
      payment: { method: 'card', cardLast4: null },
      supplier: { name: 'Clas Ohlson AB', vatNumber: 'SE556035865401', address: 'Insjön', orgNumber: null },
      invoice: { invoiceDate: '2026-12-07', currency: 'SEK' },
      totals: { total: 349, vatAmount: 69.8 },
      lineItems: [],
      vatBreakdown: [],
    })
    // The machine's own reading says nothing of the card.
    expect(keptReadingAsExtraction(reading).payment).toBeNull()
  })

  it("takes the employee's amount over a total read in kronor, and keeps the moms that was read", () => {
    const misread = { ...reading, totals: { total: 34.9, vatAmount: 69.8 } }
    expect(cardReceiptReading(misread, 349)?.totals).toEqual({ subtotal: null, vatAmount: 69.8, total: 349 })
  })

  it('never files kronor as another currency: a foreign receipt keeps its own figures', () => {
    const euro = { ...reading, invoice: { invoiceDate: '2026-12-07', currency: 'EUR' }, totals: { total: 25, vatAmount: 4 } }
    const filed = cardReceiptReading(euro, 289)
    expect(filed?.invoice.currency).toBe('EUR')
    expect(filed?.totals).toEqual({ subtotal: null, vatAmount: 4, total: 25 })
  })

  it('carries the stated amount alone where nothing was read, and is nothing where nothing is known', () => {
    const stated = cardReceiptReading(null, 450)
    expect(stated).toMatchObject({ totals: { total: 450, vatAmount: null }, invoice: { currency: 'SEK', invoiceDate: null }, payment: { method: 'card' } })
    expect(cardReceiptReading(null, null)).toBeNull()
  })
})

describe('fileCompanyCardReceipt', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mock.reset()
    serviceMock.reset()
    packageMock.mockResolvedValue(null)
    twinMock.mockResolvedValue(false)
  })

  it('files the receipt as a receipt of this company, by the person who decided, naming its report', async () => {
    answers(report({ stated_amount_sek: '359.00' }), receipt(), [], { id: 'item-1' })
    expect(await run()).toEqual({ outcome: 'filed', itemId: 'item-1' })
    expect(mock.findCall('invoice_inbox_items', 'insert')).toEqual([
      expect.objectContaining({
        company_id: 'company-1',
        user_id: 'user-1',
        status: 'received',
        source: 'upload',
        channel_context: { intake_source: 'upload', employee_expense_report_id: 'report-1' },
        document_id: 'doc-1',
        kind_hint: 'receipt',
        extraction_skipped: false,
        extracted_data: expect.objectContaining({ payment: { method: 'card', cardLast4: null }, totals: expect.objectContaining({ total: 359 }) }),
      }),
    ])
    expect(mock.findCalls('employee_expense_reports', 'eq')).toEqual([['id', 'report-1'], ['company_id', 'company-1']])
    expect(mock.findCalls('document_attachments', 'eq')).toEqual([['id', 'doc-1'], ['company_id', 'company-1']])
  })

  it('records the machine reading on the document, over the archive-only stamp and no later reading', async () => {
    answers(report({ stated_amount_sek: '359.00' }), receipt(), [], { id: 'item-1' })
    await run()
    expect(serviceMock.findCall('document_attachments', 'update')).toEqual([
      expect.objectContaining({
        extraction_model: 'invoice-inbox',
        // As it was read: what people said is on the item only.
        extracted_data: expect.objectContaining({ payment: null, totals: { subtotal: null, vatAmount: 69.8, total: 349 } }),
      }),
    ])
    expect(serviceMock.findCalls('document_attachments', 'eq')).toEqual([
      ['id', 'doc-1'],
      ['company_id', 'company-1'],
      ['extraction_model', 'skipped:archive_only'],
    ])
    // A reading that could not be recorded leaves the receipt filed.
    serviceMock.enqueue({ data: null, error: { message: 'boom' } })
    answers(report(), receipt(), [], { id: 'item-2' })
    expect(await run()).toEqual({ outcome: 'filed', itemId: 'item-2' })
  })

  it('files the amount the employee stated when nothing was read, and records no reading', async () => {
    answers(report({ reading: null, stated_amount_sek: '450.00' }), receipt(), [], { id: 'item-1' })
    await run()
    expect(mock.findCall('invoice_inbox_items', 'insert')).toEqual([
      expect.objectContaining({ extraction_skipped: true, extracted_data: expect.objectContaining({ totals: expect.objectContaining({ total: 450 }) }) }),
    ])
    expect(serviceMock.findCall('document_attachments', 'update')).toBeUndefined()
  })

  it('files a receipt nothing was read off without a reading, to be filled in there', async () => {
    answers(report({ reading: null }), receipt(), [], { id: 'item-1' })
    await run()
    expect(mock.findCall('invoice_inbox_items', 'insert')).toEqual([expect.objectContaining({ extracted_data: null, extraction_skipped: true })])
  })

  it('files no second item: the receipt is on a verifikat, has an item, or a copy of it has', async () => {
    answers(report(), receipt({ journal_entry_id: 'je-1' }))
    expect(await run()).toEqual({ outcome: 'already_there' })
    answers(report(), receipt(), [{ id: 'item-0' }])
    expect(await run()).toEqual({ outcome: 'already_there' })
    answers(report(), receipt(), [])
    twinMock.mockResolvedValueOnce(true)
    expect(await run()).toEqual({ outcome: 'already_there' })
    expect(mock.findCall('invoice_inbox_items', 'insert')).toBeUndefined()
  })

  it('files nothing for a report decided otherwise, without its receipt, or while Underlag is switched off', async () => {
    answers(report({ decision_reason: null }))
    expect(await run()).toEqual({ outcome: 'not_filed' })
    answers(report({ document_id: null }))
    expect(await run()).toEqual({ outcome: 'not_filed' })
    answers(null)
    expect(await run()).toEqual({ outcome: 'not_filed' })
    packageMock.mockResolvedValueOnce({ code: 'PACKAGE_OFF' })
    answers(report())
    expect(await run()).toEqual({ outcome: 'not_filed' })
    expect(packageMock).toHaveBeenCalledWith(client, 'company-1', 'inbox')
    expect(log.error).not.toHaveBeenCalled()
  })

  it('never throws: a failed read or insert is logged and answered as not filed', async () => {
    mock.enqueue({ data: null, error: { message: 'boom' } })
    expect(await run()).toEqual({ outcome: 'not_filed' })
    answers(report(), receipt(), [])
    mock.enqueue({ data: null, error: { message: 'boom' } })
    expect(await run()).toEqual({ outcome: 'not_filed' })
    expect(log.error).toHaveBeenCalledTimes(2)
  })
})
