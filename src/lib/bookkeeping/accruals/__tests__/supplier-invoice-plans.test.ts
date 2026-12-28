import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'

vi.mock('@/lib/logger', async (importOriginal) => {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() }
  logger.child.mockReturnValue(logger)
  return { ...(await importOriginal<typeof import('@/lib/logger')>()), createLogger: () => logger }
})
const cancelSchedules = vi.fn()
vi.mock('../service', () => ({ cancelSchedules: (...args: unknown[]) => cancelSchedules(...args) }))
const createSchedulesForSupplierInvoice = vi.fn()
vi.mock('../from-invoices', () => ({
  createSchedulesForSupplierInvoice: (...args: unknown[]) => createSchedulesForSupplierInvoice(...args),
}))

import {
  cancelSupplierInvoicePlansOfRegistration,
  planAgainAfterStornoDeleted,
  planSupplierInvoiceAgain,
} from '../supplier-invoice-plans'

const NONE = { cancelledSchedules: 0, reversedEntries: 0, failedReversals: 0 }
const ACCRUAL_LINE = { id: 'item-1', accrual_period_start: '2026-01-01', accrual_period_end: '2026-12-31' }
const FAILED_READ = { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } }

beforeEach(() => {
  vi.clearAllMocks()
  cancelSchedules.mockResolvedValue({ ...NONE, cancelledSchedules: 1 })
  createSchedulesForSupplierInvoice.mockResolvedValue({ created: 1, failed: 0, releasesFailed: 0 })
})

describe('cancelSupplierInvoicePlansOfRegistration', () => {
  it('ends the plans of the reversed registration on the storno date', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [{ id: 'plan-1' }] })

    await cancelSupplierInvoicePlansOfRegistration(
      supabase as never, 'company-1', 'user-1', { id: 'je-1', correction_of_id: null }, { reversalDate: '2026-03-20' },
    )

    expect(cancelSchedules).toHaveBeenCalledWith(
      supabase, 'company-1', 'user-1', [{ id: 'plan-1' }], expect.objectContaining({ reversalDate: '2026-03-20' }),
    )
  })

  it('asks nothing more when the verifikat has no plan', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [] })

    expect(
      await cancelSupplierInvoicePlansOfRegistration(supabase as never, 'company-1', 'user-1', { id: 'je-1', correction_of_id: null }),
    ).toEqual(NONE)
    expect(cancelSchedules).not.toHaveBeenCalled()
  })

  it('throws when the plans cannot be read', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue(FAILED_READ)

    await expect(
      cancelSupplierInvoicePlansOfRegistration(supabase as never, 'company-1', 'user-1', { id: 'je-1', correction_of_id: null }),
    ).rejects.toThrow()
  })
})

describe('planSupplierInvoiceAgain', () => {
  const plan = (supabase: unknown) => planSupplierInvoiceAgain(supabase as never, 'company-1', 'user-1', 'si-1')

  it('plans only the lines with a periodisering, from the registration', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const invoice = { id: 'si-1', registration_journal_entry_id: 'je-1', items: [ACCRUAL_LINE, { id: 'item-2' }] }
    enqueue({ data: invoice })
    enqueue({ data: [] }) // no living plan

    expect(await plan(supabase)).toEqual({ created: 1, failed: 0, releasesFailed: 0 })
    expect(createSchedulesForSupplierInvoice).toHaveBeenCalledWith(supabase, 'company-1', 'user-1', invoice, [ACCRUAL_LINE], 'je-1')
  })

  it('plans nothing without a registration in the books', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'si-1', registration_journal_entry_id: null, items: [ACCRUAL_LINE] } })

    expect(await plan(supabase)).toEqual({ created: 0, failed: 0 })
    expect(createSchedulesForSupplierInvoice).not.toHaveBeenCalled()
  })

  it('counts an invoice that cannot be read as not planned, and never throws', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue(FAILED_READ)

    expect(await plan(supabase)).toEqual({ created: 0, failed: 1 })
  })

  it('counts the months of a half ended plan that still stand', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'si-1', registration_journal_entry_id: 'je-1', items: [ACCRUAL_LINE] } })
    const halfEnded = { id: 'plan-1', status: 'active', installments: [{ status: 'cancelled' }, { status: 'posted', last_error: 'låst' }] }
    enqueue({ data: [halfEnded, { id: 'plan-2', status: 'active', installments: [{ status: 'posted' }, { status: 'pending' }] }] })
    cancelSchedules.mockResolvedValue({ ...NONE, failedReversals: 1 })

    expect(await plan(supabase)).toMatchObject({ failed: 1 })
    expect(cancelSchedules).toHaveBeenCalledWith(supabase, 'company-1', 'user-1', [halfEnded], expect.anything())
  })
})

describe('planAgainAfterStornoDeleted', () => {
  it('leaves a verifikat that registers no supplier invoice alone', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null })

    expect(await planAgainAfterStornoDeleted(supabase as never, 'company-1', 'user-1', 'je-1')).toEqual({ created: 0, failed: 0 })
  })

  it('counts a failed read instead of throwing: the storno is already deleted', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue(FAILED_READ)

    expect(await planAgainAfterStornoDeleted(supabase as never, 'company-1', 'user-1', 'je-1')).toEqual({ created: 0, failed: 1 })
  })
})
