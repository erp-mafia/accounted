import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'

const accountLinesMock = vi.fn()
const entryLinesMock = vi.fn()
vi.mock('@/lib/bookkeeping/entry-lines', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/entry-lines')>()),
  fetchEntriesWithAccountLines: (...args: unknown[]) => accountLinesMock(...args),
  fetchEntryLines: (...args: unknown[]) => entryLinesMock(...args),
}))

import { closedInPreviousSystem, yearsWithOwnResult } from '../closed-in-previous-system'

const { supabase, enqueueMany, reset, findCalls } = createQueuedMockSupabase()
const YEAR = { id: 'fy-2025', period_start: '2025-01-01', period_end: '2025-12-31' }
const ask = () => closedInPreviousSystem(supabase as never, 'company-1', YEAR)

/** A posted verifikat with one line on 8999, debit-positive. */
const on8999 = (amount: number, source_type = 'import') => ({
  id: `je-${amount}-${source_type}`,
  source_type,
  lines: [{ id: 'l', account_number: '8999', debit_amount: amount > 0 ? amount : 0, credit_amount: amount < 0 ? -amount : 0 }],
})

const NONE = { data: [] }
const ONE = { data: [{ id: 'je-1' }] }

beforeEach(() => {
  vi.clearAllMocks()
  reset()
})

describe('closedInPreviousSystem', () => {
  it.each([
    ['a profit', 1200.5],
    ['a loss', -300],
  ])('is true for an imported year with %s booked on 8999', async (_what, amount) => {
    enqueueMany([NONE, NONE])
    accountLinesMock.mockResolvedValue([on8999(amount)])

    expect(await ask()).toBe(true)
    expect(accountLinesMock).toHaveBeenCalledWith(supabase, 'company-1', {
      start: '2025-01-01',
      end: '2025-12-31',
      accounts: ['8999'],
      statuses: ['posted'],
      allLines: false,
    })
    // Every verifikat but the imported ones and the opening balance was looked for.
    expect(findCalls('journal_entries', 'not')).toEqual([['source_type', 'in', '("import","opening_balance")']])
    expect(findCalls('journal_entries', 'eq')).toEqual([['company_id', 'company-1'], ['fiscal_period_id', 'fy-2025']])
  })

  it('is false for a year that holds one verifikat made here, 8999 or not, and reads no further', async () => {
    enqueueMany([ONE])
    accountLinesMock.mockResolvedValue([on8999(1200)])
    expect(await ask()).toBe(false)
    expect(accountLinesMock).not.toHaveBeenCalled()
  })

  it('is false for a year a mailed SIE file adds to', async () => {
    enqueueMany([NONE, ONE])
    accountLinesMock.mockResolvedValue([on8999(1200)])
    expect(await ask()).toBe(false)
  })

  // Also an enskild firma whose program closed straight into 2010 or 2019.
  it('is false without a result on 8999', async () => {
    for (const entries of [[], null, [on8999(500), on8999(-500)], [on8999(500, 'opening_balance')]]) {
      enqueueMany([NONE, NONE])
      accountLinesMock.mockResolvedValue(entries)
      expect(await ask()).toBe(false)
    }
  })

  it('throws on a failed read, so the caller leaves the year out', async () => {
    enqueueMany([{ data: null, error: { message: 'timeout' } }])
    await expect(ask()).rejects.toThrow(/timeout/)

    enqueueMany([NONE, { data: null, error: { message: 'timeout' } }])
    accountLinesMock.mockResolvedValue([on8999(1200)])
    await expect(ask()).rejects.toThrow(/timeout/)

    enqueueMany([NONE, NONE])
    accountLinesMock.mockRejectedValue(new Error('rpc timeout'))
    await expect(ask()).rejects.toThrow(/rpc timeout/)
  })
})

describe('yearsWithOwnResult', () => {
  it('names the years with a verifikat made here on a result account, in one read over them all', async () => {
    entryLinesMock.mockResolvedValue([
      { journal_entries: { fiscal_period_id: 'fy-2024' } },
      { journal_entries: { fiscal_period_id: 'fy-2024' } },
    ])
    expect([...(await yearsWithOwnResult(supabase as never, 'company-1', ['fy-2023', 'fy-2024']))]).toEqual(['fy-2024'])
    expect(entryLinesMock).toHaveBeenCalledTimes(1)

    // What it asks for: verifikat made here, on classes 3-8.
    const options = entryLinesMock.mock.calls[0][0] as {
      filterEntries: (q: unknown) => unknown
      filterLines: (q: unknown) => unknown
    }
    const asked: unknown[][] = []
    const query: Record<string, unknown> = {}
    for (const method of ['eq', 'in', 'not', 'gte', 'lt']) {
      query[method] = (...args: unknown[]) => {
        asked.push([method, ...args])
        return query
      }
    }
    options.filterEntries(query)
    options.filterLines(query)
    expect(asked).toEqual([
      ['eq', 'company_id', 'company-1'],
      ['in', 'fiscal_period_id', ['fy-2023', 'fy-2024']],
      ['in', 'status', ['posted', 'reversed']],
      ['not', 'source_type', 'in', '("import","opening_balance")'],
      ['gte', 'account_number', '3'],
      ['lt', 'account_number', '9'],
    ])
  })

  it('reads nothing without a year to ask about', async () => {
    expect((await yearsWithOwnResult(supabase as never, 'company-1', [])).size).toBe(0)
    expect(entryLinesMock).not.toHaveBeenCalled()
  })
})
