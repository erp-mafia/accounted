import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

const listForCompany = vi.fn()
vi.mock('@/lib/cash-accounts/service', () => ({ listForCompany: (...args: unknown[]) => listForCompany(...args) }))

import { readInkorgPaymentAccounts } from '../payment-accounts-read'

function account(overrides: Record<string, unknown>) {
  return {
    id: 'acc',
    name: null,
    ledger_account: '1930',
    enabled: true,
    is_primary: false,
    bank_connection_id: null,
    currency: 'SEK',
    kind: 'bank',
    card_last4: null,
    ...overrides,
  }
}

/** A client whose transactions read answers `rowsByAccount[cash_account_id]` (an error for 'fail'). */
function fakeSupabase(rowsByAccount: Record<string, number | 'fail'>) {
  const reads: Array<Record<string, unknown>> = []
  const client = {
    from(table: string) {
      const filters: Record<string, unknown> = { table }
      const chain = {
        select: () => chain,
        eq: (column: string, value: unknown) => {
          filters[column] = value
          return chain
        },
        limit: async (n: number) => {
          reads.push({ ...filters, limit: n })
          const answer = rowsByAccount[String(filters.cash_account_id)] ?? 0
          if (answer === 'fail') return { data: null, error: { message: 'boom' } }
          return { data: Array.from({ length: Math.min(answer, n) }, (_, i) => ({ id: `t${i}` })), error: null }
        },
      }
      return chain
    },
  }
  return { client: client as unknown as SupabaseClient, reads }
}

describe('readInkorgPaymentAccounts', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('keeps the candidates that hold no bank row, reading one row at most per candidate in the company', async () => {
    listForCompany.mockResolvedValue([
      account({ id: 'bank', is_primary: true }),
      account({ id: 'tank', name: 'Tankkort', ledger_account: '1939' }),
      account({ id: 'card', name: 'Företagskort', ledger_account: '2890', kind: 'card', card_last4: ['5511'] }),
    ])
    const { client, reads } = fakeSupabase({ card: 3 })
    const accounts = await readInkorgPaymentAccounts(client, 'co-1')
    expect(accounts.map((a) => a.id)).toEqual(['tank'])
    expect(listForCompany).toHaveBeenCalledWith(client, 'co-1')
    // The primary is never a candidate, so its rows are never read.
    expect(reads).toHaveLength(2)
    for (const read of reads) expect(read).toMatchObject({ table: 'transactions', company_id: 'co-1', limit: 1 })
  })

  it('counts a switched-off card\'s numbers: a number it shares with a card offered here picks neither', async () => {
    const rows = [
      account({ id: 'bank', is_primary: true }),
      account({ id: 'card', name: 'Företagskort', ledger_account: '2890', kind: 'card', card_last4: ['5511', '7702'] }),
      account({ id: 'old', name: 'Gamla kortet', ledger_account: '2891', kind: 'card', card_last4: ['5511'], enabled: false }),
    ]
    // As the service reads: enabledOnly leaves the switched-off card out.
    listForCompany.mockImplementation(async (_client: unknown, _company: unknown, opts?: { enabledOnly?: boolean }) =>
      rows.filter((r) => !opts?.enabledOnly || r.enabled),
    )
    const { client } = fakeSupabase({})
    const accounts = await readInkorgPaymentAccounts(client, 'co-1')
    expect(accounts.map((a) => [a.id, a.card_last4])).toEqual([['card', ['7702']]])
  })

  it('reads nothing more when the company has no candidate', async () => {
    listForCompany.mockResolvedValue([account({ id: 'bank', is_primary: true })])
    const { client, reads } = fakeSupabase({})
    expect(await readInkorgPaymentAccounts(client, 'co-1')).toEqual([])
    expect(reads).toHaveLength(0)
  })

  it('throws when a row read fails, so the page offers none rather than one beside a row it could not see', async () => {
    listForCompany.mockResolvedValue([account({ id: 'bank', is_primary: true }), account({ id: 'tank', ledger_account: '1939' })])
    const { client } = fakeSupabase({ tank: 'fail' })
    await expect(readInkorgPaymentAccounts(client, 'co-1')).rejects.toThrow(/bank row read failed/)
  })
})
