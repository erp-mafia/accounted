import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'

const { createEntry } = vi.hoisted(() => ({ createEntry: vi.fn() }))
vi.mock('@/lib/bookkeeping/invoice-entries', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/invoice-entries')>()),
  createInvoiceJournalEntry: createEntry,
}))

import { createSelfBilledSaleInvoice } from '../self-billed-sale'

/**
 * A received självfaktura whose booking call threw. The engine posts in one
 * database call, and the answer to it can be lost, so the books decide
 * whether the invoice is taken out again.
 */
let db: ReturnType<typeof createTableMockSupabase>

const register = () =>
  createSelfBilledSaleInvoice(db.supabase as never, 'company-1', 'user-1', {
    customer_id: 'cust-1',
    external_invoice_number: 'KUND-55012',
    invoice_date: '2026-06-01',
    received_date: '2026-06-02',
    due_date: '2026-06-30',
    currency: 'SEK',
    items: [{ description: 'Konsulttjänst', quantity: 10, unit: 'tim', unit_price: 1000, vat_rate: 25 }],
  })

beforeEach(() => {
  vi.clearAllMocks()
  db = createTableMockSupabase({
    customers: { data: { id: 'cust-1', name: 'Kunden AB', customer_type: 'swedish_business', vat_number_validated: false, country: 'SE' } },
    company_settings: { data: { accounting_method: 'accrual', entity_type: 'aktiebolag' } },
    companies: { data: { entity_type: 'aktiebolag' } },
    invoices: { data: { id: 'inv-1', status: 'sent' } },
  })
  createEntry.mockRejectedValue(new Error('fetch failed'))
})

describe('a self-billed sale whose booking threw', () => {
  it('with nothing in the books: the invoice goes and the error is answered', async () => {
    db.setTable('journal_entries', { data: null })
    await expect(register()).rejects.toThrow('fetch failed')
    expect(db.findCalls('invoices', 'delete')).toHaveLength(1)
  })

  // The engine answers null when its read after the posting fails, as it does when no fiscal year takes the date.
  it.each([
    ['threw', () => createEntry.mockRejectedValue(new Error('fetch failed'))],
    ['answered no verifikat', () => createEntry.mockResolvedValue(null)],
  ])('with the verifikat posted although the booking %s: the invoice stays and names it', async (_how, booking) => {
    booking()
    db.setTable('journal_entries', { data: { id: 'je-posted', status: 'posted' } })
    expect(await register()).toMatchObject({ ok: true, journalEntryId: 'je-posted' })
    expect(db.findCalls('invoices', 'delete')).toHaveLength(0)
    expect(db.payloads('invoices', 'update')).toContainEqual({ journal_entry_id: 'je-posted' })
    expect(db.findCalls('journal_entries', 'eq')).toEqual(expect.arrayContaining([['source_type', 'invoice_created'], ['source_id', 'inv-1']]))
  })

  it('with no fiscal year for the date and nothing in the books: the invoice goes', async () => {
    createEntry.mockResolvedValue(null)
    db.setTable('journal_entries', { data: null })
    expect(await register()).toEqual({ ok: false, failure: { code: 'no_fiscal_period' } })
    expect(db.findCalls('invoices', 'delete')).toHaveLength(1)
  })

  it('with books that cannot be read: the invoice stays, and the answer says it was saved', async () => {
    db.setTable('journal_entries', { error: { message: 'canceling statement due to statement timeout', code: '57014' } })
    expect(await register()).toEqual({ ok: false, failure: { code: 'kept_unread', invoiceId: 'inv-1' } })
    expect(db.findCalls('invoices', 'delete')).toHaveLength(0)
  })
})
