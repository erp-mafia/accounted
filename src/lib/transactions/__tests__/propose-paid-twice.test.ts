/**
 * proposeForTransactions and a row Att göra tells of as a salary, an invoice
 * or an utlägg that left the account twice (lib/worklist/paid-twice.ts):
 * booked as one more payment it counts the payment twice, so the row gets no
 * proposal at all. The payment's own row proposes as before.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase, makeTransaction } from '@/tests/helpers'
import type { SupabaseClient } from '@supabase/supabase-js'

vi.mock('@/lib/worklist/paid-twice', () => ({ listPaymentsPaidTwice: vi.fn(async () => []), listRowsToProposeNothingFor: vi.fn() }))
vi.mock('@/lib/composition/clearing-proposals', () => ({ CLEARING_PROPOSERS: [] }))

import { listRowsToProposeNothingFor } from '@/lib/worklist/paid-twice'
import { proposeForTransactions } from '../propose'

const rows = ['extra', 'own'].map((id) => makeTransaction({ id, amount: -25140.25, description: 'Lön 2026-12', original_description: 'Lön 2026-12', merchant_name: null }))

const propose = async () => {
  const { supabase } = createTableMockSupabase({
    mapping_rules: { data: [], error: null },
    categorization_templates: { data: [], error: null },
    company_settings: { data: { entity_type: 'aktiebolag', direct_booking_enabled: true }, error: null },
    transaction_assistant_reads: { data: [], error: null },
  })
  return proposeForTransactions(supabase as unknown as SupabaseClient, 'company-1', rows)
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('proposeForTransactions: a payment that left the account twice', () => {
  it('proposes nothing for the extra row, says which it is, and proposes for the other as before', async () => {
    vi.mocked(listRowsToProposeNothingFor).mockResolvedValue(['extra', 'a-row-not-asked-about'])
    const { proposals, paid_twice } = await propose()
    expect(listRowsToProposeNothingFor).toHaveBeenCalledWith(expect.anything(), 'company-1')
    expect(proposals.extra).toEqual([])
    expect(proposals.own![0]).toMatchObject({ template_id: 'personnel_salary' })
    expect(proposals).not.toHaveProperty('a-row-not-asked-about')
    expect(paid_twice).toEqual(['extra'])
  })

  it('proposes as before when no row is told of, and when that cannot be read', async () => {
    vi.mocked(listRowsToProposeNothingFor).mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('timeout'))
    for (const answer of [await propose(), await propose()]) {
      expect(answer.proposals.extra![0]).toMatchObject({ template_id: 'personnel_salary' })
      expect(answer).not.toHaveProperty('paid_twice')
    }
    expect(listRowsToProposeNothingFor).toHaveBeenCalledTimes(2)
  })
})
