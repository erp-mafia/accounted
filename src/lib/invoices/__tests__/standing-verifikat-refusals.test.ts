import { beforeEach, describe, expect, it, vi } from 'vitest'

const { mockUnlinked } = vi.hoisted(() => ({ mockUnlinked: vi.fn() }))
vi.mock('@/lib/invoices/unlinked-verifikat', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/invoices/unlinked-verifikat')>()),
  unlinkedVerifikatRefusal: mockUnlinked,
}))

import { issueStandingRefusal } from '@/lib/invoices/issue-and-book-invoice'
import { unlinkedMatchRefusal, unlinkedMatchRefusalAtStaging } from '@/lib/invoices/book-customer-bank-match'
import { createQueuedMockSupabase } from '@/tests/helpers'

const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() } as never
const supabase = {} as never
const STANDING = { code: 'VOUCHER_POSTED_NOT_LINKED' as const, details: { journal_entry_id: 'je-1', voucher: 'A1', invoice_id: 'inv-1' } }
const invoice = { id: 'inv-1', document_type: 'invoice', vat_treatment: 'standard_25' } as const

beforeEach(() => {
  vi.clearAllMocks()
  mockUnlinked.mockResolvedValue(null)
})

describe('issueStandingRefusal', () => {
  it('asks for the payment with the sale when the issue books', async () => {
    mockUnlinked.mockResolvedValue(STANDING)
    const refusal = await issueStandingRefusal(supabase, 'c-1', invoice, { accounting_method: 'accrual' }, false, log)
    expect(refusal).toEqual({ code: 'VOUCHER_POSTED_NOT_LINKED', details: STANDING.details })
    expect(mockUnlinked).toHaveBeenCalledWith(supabase, 'c-1', ['inv-1'], 'payment_with_sale')
  })

  it('reads nothing when the issue books nothing', async () => {
    const deferred = { accounting_method: 'accrual', defer_invoice_booking: true }
    expect(await issueStandingRefusal(supabase, 'c-1', invoice, deferred, false, log)).toBeNull()
    expect(await issueStandingRefusal(supabase, 'c-1', { ...invoice, document_type: 'quote' }, {}, false, log)).toBeNull()
    expect(mockUnlinked).not.toHaveBeenCalled()
  })

  it('asks for a kontantfaktura whatever the method', async () => {
    await issueStandingRefusal(supabase, 'c-1', invoice, { accounting_method: 'cash' }, true, log)
    expect(mockUnlinked).toHaveBeenCalledWith(supabase, 'c-1', ['inv-1'], 'payment_with_sale')
  })

  it('refuses when the books cannot be read', async () => {
    mockUnlinked.mockRejectedValue(new Error('read failed'))
    expect(await issueStandingRefusal(supabase, 'c-1', invoice, {}, false, log)).toEqual({ code: 'INVOICE_MARK_SENT_BOOK_FAILED' })
  })
})

describe('unlinkedMatchRefusal', () => {
  it.each([
    ['a booked invoice', { id: 'inv-1', journal_entry_id: 'je-0', document_type: 'invoice' }, { accountingMethod: 'cash', isFullyPaid: true }, 'payment'],
    ['faktureringsmetoden', { id: 'inv-1', journal_entry_id: null, document_type: 'invoice' }, { accountingMethod: 'accrual', isFullyPaid: true }, 'payment'],
    ['kontantmetoden, paid in full', { id: 'inv-1', journal_entry_id: null, document_type: 'invoice' }, { accountingMethod: 'cash', isFullyPaid: true }, 'payment_with_sale'],
    ['kontantmetoden, in part', { id: 'inv-1', journal_entry_id: null, document_type: 'invoice' }, { accountingMethod: 'cash', isFullyPaid: false }, 'payment'],
    [
      'custom lines that book the revenue',
      { id: 'inv-1', journal_entry_id: null, document_type: 'invoice' },
      { accountingMethod: 'accrual', isFullyPaid: true, customLines: [{ account_number: '3001', debit_amount: 0, credit_amount: 100 }] },
      'payment_with_sale',
    ],
  ] as const)('asks for what the match posts: %s', async (_label, inv, shape, kind) => {
    await unlinkedMatchRefusal(supabase, 'c-1', inv, shape)
    expect(mockUnlinked).toHaveBeenCalledWith(supabase, 'c-1', ['inv-1'], kind)
  })

  it('at staging reads the method, and refuses when it cannot', async () => {
    const { supabase: read, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { accounting_method: 'cash' }, error: null })
    mockUnlinked.mockResolvedValue(STANDING)
    expect(await unlinkedMatchRefusalAtStaging(read as never, 'c-1', { id: 'inv-1', journal_entry_id: null, document_type: 'invoice' }, undefined)).toEqual(STANDING)
    expect(mockUnlinked).toHaveBeenCalledWith(read, 'c-1', ['inv-1'], 'payment_with_sale')

    enqueue({ data: null, error: { message: 'down', code: '500' } })
    await expect(unlinkedMatchRefusalAtStaging(read as never, 'c-1', { id: 'inv-1', journal_entry_id: null, document_type: 'invoice' }, true)).rejects.toThrow()
  })
})
