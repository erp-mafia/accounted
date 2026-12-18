/**
 * A read of the bank row that fails (a statement timeout) is no answer about
 * the row: delete, edit and the exchange-rate refresh answer the read's own
 * error and write nothing, never "not found". An id that is no uuid (22P02)
 * matches no row and stays not found.
 */
import { describe, it, expect } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { createLogger } from '@/lib/logger'
import { deleteTransaction, refreshTransactionExchangeRate, updateTransaction } from '../manage'

const TX = '1f2e3d4c-5b6a-4978-8a6b-5c4d3e2f1a0b'
const timeout = { code: '57014', message: 'canceling statement due to statement timeout' }

function ctx(supabase: unknown) {
  return { supabase: supabase as never, companyId: 'company-1', userId: 'user-1', log: createLogger('test') }
}

const doors = [
  { name: 'delete', run: (s: unknown) => deleteTransaction(ctx(s), TX) },
  { name: 'edit', run: (s: unknown) => updateTransaction(ctx(s), TX, { description: 'Hyra' } as never) },
  { name: 'exchange-rate refresh', run: (s: unknown) => refreshTransactionExchangeRate(ctx(s), TX) },
]

describe('transaction manage: a failed read is not "not found"', () => {
  it.each(doors)('$name: a failed read is the read\'s error, and nothing is written', async ({ run }) => {
    const { supabase, findCalls } = createTableMockSupabase({ transactions: { data: null, error: timeout } })
    expect(await run(supabase)).toMatchObject({ ok: false, code: 'UNKNOWN_ERROR', error: timeout })
    expect(findCalls('transactions', 'update')).toEqual([])
    expect(findCalls('transactions', 'delete')).toEqual([])
  })

  it.each(doors)('$name: no row, or an id that is no uuid, is not found', async ({ run }) => {
    for (const answer of [{ data: null }, { data: null, error: { code: '22P02', message: 'invalid input syntax for type uuid' } }]) {
      const { supabase } = createTableMockSupabase({ transactions: answer })
      expect(await run(supabase)).toMatchObject({ ok: false, code: 'TX_CATEGORIZE_TX_NOT_FOUND' })
    }
  })
})
