import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createRowsMockSupabase } from '@/tests/helpers'

vi.mock('@/lib/invoices/supplier-invoice-retro-match', () => ({
  proposeSupplierInvoicePayments: vi.fn(async (_supabase: unknown, _companyId: string, ids: readonly string[]) =>
    ids.filter((id) => id.startsWith('found')).map((id) => ({ invoiceId: id, transactionId: `tx-${id}`, confidence: 0.92, matchMethod: 'amount_bankgiro' })),
  ),
}))

import { proposeSupplierInvoicePayments } from '@/lib/invoices/supplier-invoice-retro-match'
import {
  checkOverdueSupplierInvoicePayments,
  newOverdueCheckMemory,
  OVERDUE_CHECK_COOLDOWN_MS,
  OVERDUE_CHECKS_PER_READ,
  OVERDUE_RECHECK_MS,
  overdueToCheck,
  scheduleOverdueSupplierPaymentCheck,
} from '../supplier-invoice-payment-check'

const COMPANY = 'company-1'
const NOW = Date.parse('2026-12-16T10:00:00Z')
const propose = vi.mocked(proposeSupplierInvoicePayments)

const invoice = (id: string, due: string, over: Record<string, unknown> = {}) => ({
  id,
  company_id: COMPANY,
  status: 'overdue',
  is_credit_note: false,
  remaining_amount: 4500,
  due_date: due,
  ...over,
})

beforeEach(() => {
  vi.clearAllMocks()
})

describe('overdueToCheck', () => {
  it('takes the first not looked at lately, in the order given, up to the limit', () => {
    const checked = new Map([
      ['a', NOW - 1000],
      ['b', NOW - OVERDUE_RECHECK_MS],
    ])
    expect(overdueToCheck(['a', 'b', 'c', 'd'], checked, NOW, 2)).toEqual(['b', 'c'])
    expect(overdueToCheck(['a'], checked, NOW)).toEqual([])
  })
})

describe('checkOverdueSupplierInvoicePayments', () => {
  it('looks at the most recently due overdue invoices of the company, and only those', async () => {
    const { supabase } = createRowsMockSupabase({
      supplier_invoices: [
        invoice('found-1', '2026-12-10'),
        invoice('old', '2026-06-01'),
        invoice('not-due', '2026-12-30'),
        invoice('paid', '2026-12-01', { status: 'paid', remaining_amount: 0 }),
        invoice('credit', '2026-12-01', { is_credit_note: true }),
        invoice('disputed', '2026-12-01', { status: 'disputed' }),
        invoice('other-company', '2026-12-12', { company_id: 'company-2' }),
      ],
    })
    const found = await checkOverdueSupplierInvoicePayments(supabase as never, COMPANY, 'user-1', { now: NOW, memory: newOverdueCheckMemory() })
    expect(found).toEqual(['found-1'])
    expect(propose).toHaveBeenCalledWith(supabase, COMPANY, ['found-1', 'old'], expect.objectContaining({ userId: 'user-1' }))
  })

  it('runs once per company per cooldown, and moves down the list from one run to the next', async () => {
    const many = Array.from({ length: OVERDUE_CHECKS_PER_READ + 3 }, (_, i) => invoice(`si-${String(i).padStart(2, '0')}`, `2026-11-${String(i + 1).padStart(2, '0')}`))
    const { supabase } = createRowsMockSupabase({ supplier_invoices: many })
    const memory = newOverdueCheckMemory()

    await checkOverdueSupplierInvoicePayments(supabase as never, COMPANY, 'user-1', { now: NOW, memory })
    const first = propose.mock.calls[0][2]
    expect(first).toHaveLength(OVERDUE_CHECKS_PER_READ)
    // Most recently due first.
    expect(first[0]).toBe(`si-${String(OVERDUE_CHECKS_PER_READ + 2).padStart(2, '0')}`)

    // Within the cooldown: nothing is read.
    await checkOverdueSupplierInvoicePayments(supabase as never, COMPANY, 'user-1', { now: NOW + 1000, memory })
    expect(propose).toHaveBeenCalledTimes(1)

    // After it: the ones not looked at yet.
    await checkOverdueSupplierInvoicePayments(supabase as never, COMPANY, 'user-1', { now: NOW + OVERDUE_CHECK_COOLDOWN_MS, memory })
    expect(propose.mock.calls[1][2]).toEqual(['si-02', 'si-01', 'si-00'])
  })

  it('never throws: a failed read is logged and answers nothing', async () => {
    const failing = {
      from: () => {
        throw new Error('statement timeout')
      },
    }
    const log = { warn: vi.fn() }
    expect(await checkOverdueSupplierInvoicePayments(failing as never, COMPANY, 'user-1', { now: NOW, memory: newOverdueCheckMemory(), log })).toEqual([])
    expect(log.warn).toHaveBeenCalledWith('overdue supplier invoice payment check failed', expect.objectContaining({ companyId: COMPANY }))
  })
})

describe('scheduleOverdueSupplierPaymentCheck', () => {
  it('runs nothing outside a request: the read answers as before', () => {
    const { supabase, calls } = createRowsMockSupabase({ supplier_invoices: [invoice('found-1', '2026-12-10')] })
    expect(() => scheduleOverdueSupplierPaymentCheck({ supabase: supabase as never, companyId: COMPANY, user: { id: 'user-1' } })).not.toThrow()
    expect(calls).toEqual([])
    expect(propose).not.toHaveBeenCalled()
  })
})
