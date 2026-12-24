/**
 * payment_failed: the salaries and the supplier invoices whose bank payment
 * did not go through, the payments nobody signed and those the bank has gone
 * quiet about, in one list. What each lists is in failed-payments.test.ts and
 * unheard-payments.test.ts in lib/payments/orders/__tests__.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

const reads = vi.hoisted(() => ({ salaries: vi.fn(), unsigned: vi.fn(), unheard: vi.fn(), invoices: vi.fn() }))
vi.mock('@/lib/payments/orders/failed-payments', () => ({
  listSalariesAfterFailedPayment: reads.salaries,
  listPaymentsInStoppedSignings: reads.unsigned,
  listInvoicesAfterFailedPayment: reads.invoices,
}))
vi.mock('@/lib/payments/orders/unheard-payments', () => ({ listUnheardPayments: reads.unheard }))

import { correctedSalariesToSettle } from '@/lib/salary/payment/earlier-pay'
import { countPaymentsFailedDue, listPaymentsFailedDue } from '../categories'

const supabase = {} as SupabaseClient
const SALARY = { kind: 'salary', salary_run_id: 'run-1' }
const UNSIGNED = { kind: 'stopped_signing', payee_names: ['Anna'] }
const UNHEARD = { kind: 'unheard', state: 'day_passed', payee_names: ['Bertil'] }
const INVOICE = { kind: 'supplier_invoice', supplier_invoice_id: 'inv-1' }

beforeEach(() => {
  vi.clearAllMocks()
  reads.salaries.mockResolvedValue([SALARY])
  reads.unsigned.mockResolvedValue([UNSIGNED])
  reads.unheard.mockResolvedValue([UNHEARD])
  reads.invoices.mockResolvedValue([INVOICE])
})

describe('listPaymentsFailedDue', () => {
  it('lists the salaries first, then the payments nobody signed, the unheard ones and the supplier invoices, and counts them all', async () => {
    expect(await listPaymentsFailedDue(supabase, 'c1')).toEqual([SALARY, UNSIGNED, UNHEARD, INVOICE])
    expect(await countPaymentsFailedDue(supabase, 'c1')).toBe(4)
    // The corrections of the salaries' runs are payroll's to read.
    expect(reads.salaries).toHaveBeenCalledWith(supabase, 'c1', correctedSalariesToSettle)
    for (const read of [reads.unsigned, reads.unheard, reads.invoices]) expect(read).toHaveBeenCalledWith(supabase, 'c1')
  })

  it('keeps the other kinds when one cannot be read', async () => {
    const all = [SALARY, UNSIGNED, UNHEARD, INVOICE]
    for (const [read, unread] of [[reads.salaries, SALARY], [reads.unsigned, UNSIGNED], [reads.unheard, UNHEARD], [reads.invoices, INVOICE]] as const) {
      read.mockRejectedValueOnce({ message: 'boom' })
      expect(await listPaymentsFailedDue(supabase, 'c1')).toEqual(all.filter((row) => row !== unread))
    }
  })
})
