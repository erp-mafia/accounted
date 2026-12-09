import { describe, it, expect } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { findNetPayBookedFromBank } from '../net-pay-booked-from-bank'

const RUN = { payment_date: '2026-11-25' }

// The bank row was booked as "Lön (netto)" the day before the payment date:
// 7210 debit, 1930 credit, the run's whole net pay.
const bankRowEntry = {
  id: 'je-bank',
  entry_date: '2026-11-24',
  voucher_series: 'A',
  voucher_number: 60,
  source_type: 'bank_transaction',
  company_id: 'company-1',
}

describe('findNetPayBookedFromBank', () => {
  it('finds the bank row booked as net salary before the run', async () => {
    const { supabase, enqueueMany, findCall, findCalls } = createQueuedMockSupabase()
    enqueueMany([
      { data: [bankRowEntry] },
      { data: [{ id: 'l2', journal_entry_id: 'je-bank', credit_amount: 5265 }] },
      { data: [{ id: 'l1', journal_entry_id: 'je-bank', account_number: '7210', debit_amount: 5265 }] },
    ])

    const hit = await findNetPayBookedFromBank(supabase as never, 'company-1', RUN, '1930', 5265)

    expect(hit).toEqual({ journal_entry_id: 'je-bank', voucher: 'A60', entry_date: '2026-11-24', amount: 5265 })
    // Posted vouchers of the company, a week either side of the payment date,
    // read on their credit legs on the run's bank account.
    expect(findCalls('journal_entries', 'eq')).toEqual([
      ['company_id', 'company-1'],
      ['status', 'posted'],
    ])
    expect(findCall('journal_entries', 'gte')).toEqual(['entry_date', '2026-11-18'])
    expect(findCall('journal_entries', 'lte')).toEqual(['entry_date', '2026-12-02'])
    expect(findCalls('journal_entry_lines', 'eq')).toContainEqual(['account_number', '1930'])
    expect(findCalls('journal_entry_lines', 'gt')).toContainEqual(['credit_amount', 0])
  })

  it.each(['salary_payment', 'storno', 'correction'])('never counts a %s verifikat', async (sourceType) => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([
      { data: [{ ...bankRowEntry, id: 'je-other', source_type: sourceType }] },
      { data: [{ id: 'l2', journal_entry_id: 'je-other', credit_amount: 5265 }] },
      { data: [{ id: 'l1', journal_entry_id: 'je-other', account_number: '7210', debit_amount: 5265 }] },
    ])

    expect(await findNetPayBookedFromBank(supabase as never, 'company-1', RUN, '1930', 5265)).toBeNull()
  })

  it('counts a payout split over several personnel accounts', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([
      { data: [bankRowEntry] },
      { data: [{ id: 'l3', journal_entry_id: 'je-bank', credit_amount: 5265 }] },
      {
        data: [
          { id: 'l1', journal_entry_id: 'je-bank', account_number: '7210', debit_amount: 4000 },
          { id: 'l2', journal_entry_id: 'je-bank', account_number: '7323', debit_amount: 1265 },
        ],
      },
    ])

    const hit = await findNetPayBookedFromBank(supabase as never, 'company-1', RUN, '1930', 5265)

    expect(hit?.journal_entry_id).toBe('je-bank')
  })

  it('leaves alone a payment of the same amount that is not a personnel cost', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([
      { data: [{ ...bankRowEntry, id: 'je-supplier' }] },
      { data: [{ id: 'l2', journal_entry_id: 'je-supplier', credit_amount: 5265 }] },
      { data: [{ id: 'l1', journal_entry_id: 'je-supplier', account_number: '2440', debit_amount: 5265 }] },
    ])

    expect(await findNetPayBookedFromBank(supabase as never, 'company-1', RUN, '1930', 5265)).toBeNull()
  })

  it('leaves alone a bank payment of another amount, even with the net pay on a personnel account', async () => {
    // 6 000 kr out of the bank: 5 265 on 7210 and 735 repaid on 2893.
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([
      { data: [bankRowEntry] },
      { data: [{ id: 'l3', journal_entry_id: 'je-bank', credit_amount: 6000 }] },
      {
        data: [
          { id: 'l1', journal_entry_id: 'je-bank', account_number: '7210', debit_amount: 5265 },
          { id: 'l2', journal_entry_id: 'je-bank', account_number: '2893', debit_amount: 735 },
        ],
      },
    ])

    expect(await findNetPayBookedFromBank(supabase as never, 'company-1', RUN, '1930', 5265)).toBeNull()
  })

  it('leaves alone a verifikat that books only part of the payout as personnel cost', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([
      { data: [bankRowEntry] },
      { data: [{ id: 'l3', journal_entry_id: 'je-bank', credit_amount: 5265 }] },
      {
        data: [
          { id: 'l1', journal_entry_id: 'je-bank', account_number: '7210', debit_amount: 265 },
          { id: 'l2', journal_entry_id: 'je-bank', account_number: '2893', debit_amount: 5000 },
        ],
      },
    ])

    expect(await findNetPayBookedFromBank(supabase as never, 'company-1', RUN, '1930', 5265)).toBeNull()
  })

  it('reads nothing for a run with no payout', async () => {
    const { supabase, calls } = createQueuedMockSupabase()

    expect(await findNetPayBookedFromBank(supabase as never, 'company-1', RUN, '1930', 0)).toBeNull()
    expect(calls).toHaveLength(0)
  })
})
