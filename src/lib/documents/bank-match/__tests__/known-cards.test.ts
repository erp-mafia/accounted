import { describe, expect, it } from 'vitest'
import { createGatewaySupabase } from '@/tests/gateway-supabase'
import { createTableMockSupabase } from '@/tests/helpers'
import { readKnownCards, STATEMENT_ROWS_PER_CARD } from '../known-cards'

const COMPANY = 'company-1'

describe('readKnownCards', () => {
  it('a registered company card is known without a bank read', async () => {
    const { supabase, tables, findCalls } = createTableMockSupabase({
      cash_accounts: { data: [{ card_last4: ['6776', '1111'] }] },
    })
    expect([...(await readKnownCards(supabase as never, COMPANY, ['6776']))]).toEqual(['6776'])
    expect(tables()).not.toContain('transactions')
    expect(findCalls('cash_accounts', 'eq')).toEqual([['company_id', COMPANY], ['kind', 'card']])
  })

  it('a card the company\'s own bank rows print as a card token is known', async () => {
    const { supabase, findCalls } = createTableMockSupabase({
      cash_accounts: { data: [] },
      transactions: { data: [{ merchant_name: null, description: 'UBER TRIP K6776', original_description: null }] },
    })
    expect([...(await readKnownCards(supabase as never, COMPANY, ['6776']))]).toEqual(['6776'])
    expect(findCalls('transactions', 'eq')).toEqual([['company_id', COMPANY]])
  })

  it('the same digits as an amount or an order number are no card; a misread number is unknown (crm#1534)', async () => {
    const { supabase } = createTableMockSupabase({
      cash_accounts: { data: [{ card_last4: ['6776'] }] },
      transactions: { data: [{ merchant_name: null, description: 'ORDER 5905 BETALNING 2026-10-27', original_description: null }] },
    })
    expect((await readKnownCards(supabase as never, COMPANY, ['5905'])).size).toBe(0)
  })

  it('looks for the number in every text of the company\'s own bank rows, newest first', async () => {
    const row = (text: Record<string, string>, over: Record<string, unknown> = {}) => ({
      company_id: COMPANY, date: '2026-11-02', merchant_name: null, description: null, original_description: null, ...text, ...over,
    })
    const { supabase, unmodelled } = createGatewaySupabase({
      cash_accounts: [],
      transactions: [
        row({ merchant_name: 'ICA K1111' }),
        row({ description: 'KORTKÖP ****2222' }),
        row({ original_description: 'Kort 3333 BUTIK' }),
        row({ description: 'KORTKÖP K4444' }, { company_id: 'company-2' }),
        // 5555 is a card only on a row older than the newest ones that hold its digits.
        ...Array.from({ length: STATEMENT_ROWS_PER_CARD }, () => row({ description: 'ORDER 5555' })),
        row({ description: 'KORTKÖP K5555' }, { date: '2026-01-02' }),
        // 6666 is one of those older rows too, with no newer ones of its own.
        row({ description: 'KORTKÖP K6666' }, { date: '2026-01-02' }),
      ],
    })

    const known = await readKnownCards(supabase, COMPANY, ['1111', '2222', '3333', '4444', '5555', '6666', '7777'])

    expect([...known].sort()).toEqual(['1111', '2222', '3333', '6666'])
    expect(unmodelled).toEqual([])
  })

  it('reads nothing for no card number', async () => {
    const { supabase, tables } = createTableMockSupabase({})
    expect((await readKnownCards(supabase as never, COMPANY, [null, '', '12345'])).size).toBe(0)
    expect(tables()).toEqual([])
  })

  it('throws on a failed read, for the caller to treat the card as unknown', async () => {
    const { supabase } = createTableMockSupabase({ cash_accounts: { data: null, error: { message: 'boom' } } })
    await expect(readKnownCards(supabase as never, COMPANY, ['6776'])).rejects.toThrow('card account read failed')
  })
})
