import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'

const { createEntry, locked } = vi.hoisted(() => ({ createEntry: vi.fn(), locked: vi.fn() }))
vi.mock('@/lib/bookkeeping/invoice-entries', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/invoice-entries')>()),
  createInvoiceJournalEntry: createEntry,
}))
vi.mock('@/lib/api/v1/check-period-lock', () => ({ checkPeriodLock: locked }))

import { bookInvoice } from '../book-service'
import type { OperationContext } from '@/lib/operations/types'

/**
 * Bokför on a received självfaktura whose verifikat was posted at its
 * registration and is not named on it: only the link is missing, so nothing
 * that stands in the way of a new verifikat stands in the way of this.
 */
describe('bookInvoice: a self-billed sale whose verifikat stands', () => {
  let db: ReturnType<typeof createTableMockSupabase>
  let ctx: OperationContext
  const row = { id: 'inv-1', status: 'partially_paid', invoice_date: '2026-06-01', document_type: 'invoice', is_self_billed: true, journal_entry_id: null, items: [] }

  beforeEach(() => {
    vi.clearAllMocks()
    locked.mockResolvedValue({ locked: true, reason: 'period_locked' })
    db = createTableMockSupabase({
      invoices: { data: row },
      company_settings: { data: { accounting_method: 'accrual', entity_type: 'aktiebolag' } },
      companies: { data: { entity_type: 'aktiebolag' } },
      journal_entries: { data: { id: 'je-standing', status: 'posted' } },
    })
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
    ctx = { supabase: db.supabase as never, companyId: 'company-1', userId: 'user-1', log: log as never }
  })

  it('links it, though the month is locked and the invoice partly paid', async () => {
    expect(await bookInvoice(ctx, 'inv-1')).toMatchObject({ ok: true, data: { journal_entry_id: 'je-standing' } })
    expect(db.payloads('invoices', 'update')).toEqual([{ journal_entry_id: 'je-standing' }])
    expect(createEntry).not.toHaveBeenCalled()
  })

  it('answers a preview as booked, so a payment clears what the verifikat put on 1510', async () => {
    expect(await bookInvoice(ctx, 'inv-1', { dryRun: true })).toEqual({ ok: false, code: 'INVOICE_BOOK_ALREADY_BOOKED' })
  })

  it('refuses a faktura whose sale a payment verifikat already books, and posts nothing', async () => {
    db.setTable('invoices', [{ data: { ...row, status: 'sent', is_self_billed: false } }, { data: [] }])
    db.setTable('journal_entries', [{ data: null }, { data: [{ id: 'je-cash', source_id: 'inv-1', voucher_series: 'A', voucher_number: 7 }] }])
    db.setTable('invoice_payments', { data: [] })
    const refusal = { ok: false, code: 'VOUCHER_POSTED_NOT_LINKED', details: { journal_entry_id: 'je-cash', voucher: 'A7', invoice_id: 'inv-1' } }
    expect(await bookInvoice(ctx, 'inv-1')).toEqual(refusal)
    expect(createEntry).not.toHaveBeenCalled()
    expect(db.payloads('invoices', 'update')).toEqual([])
  })

  it('is refused as before when none stands', async () => {
    db.setTable('journal_entries', { data: null })
    expect(await bookInvoice(ctx, 'inv-1')).toMatchObject({ ok: false, code: 'INVOICE_BOOK_INVALID_STATUS' })
  })
})
