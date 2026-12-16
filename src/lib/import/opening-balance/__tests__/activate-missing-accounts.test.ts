import { describe, it, expect, beforeEach } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { activateMissingAccounts } from '../execute-helpers'

const { supabase, enqueue, reset, findCall } = createQueuedMockSupabase()

// An opening balance from an older chart names accounts BAS 2026 does not
// have. They are classified as every other door classifies them: 1239
// (ackumulerade avskrivningar på installationer before BAS 2026) is an asset
// with a credit balance, 2199 an obeskattad reserv.
describe('activateMissingAccounts', () => {
  beforeEach(() => reset())

  it('classifies accounts outside BAS with the shared classifier', async () => {
    enqueue({ data: [] }) // the chart has none of them
    enqueue({ data: null }) // insert

    const result = await activateMissingAccounts(supabase as never, 'company-1', 'user-1', ['1230', '1239', '2199'])

    expect(result).toEqual({ ok: true })
    const [rows] = findCall('chart_of_accounts', 'insert') as [Array<{ account_number: string; account_type: string; normal_balance: string }>]
    expect(rows.map(({ account_number, account_type, normal_balance }) => [account_number, account_type, normal_balance])).toEqual([
      ['1230', 'asset', 'debit'],
      ['1239', 'asset', 'credit'],
      ['2199', 'untaxed_reserves', 'credit'],
    ])
  })
})
