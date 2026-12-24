import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase, createTableMockSupabase } from '@/tests/helpers'
import { getStructuredError } from '@/lib/errors/get-structured-error'
import type { UnderlagFetch } from '@/lib/providers/underlag-fetch'

const readFetch = vi.hoisted(() => vi.fn())
vi.mock('@/lib/providers/underlag-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/providers/underlag-fetch')>()),
  readUnderlagFetch: readFetch,
}))

import { assertUnderlagFetched, underlagFetchHolding, underlagFetchMessage } from '../underlag-fetch-hold'

const RUNNING: UnderlagFetch = { state: 'running', provider: 'fortnox', providerName: 'Fortnox', scanned: 4120, total: 6916 }
const YEAR = { name: 'Räkenskapsår 2024', period_start: '2024-01-01', period_end: '2024-12-31' }

/** The company's books with that many verifikat from the previous program in the year. */
function books(imported: number) {
  const { supabase, enqueue } = createQueuedMockSupabase()
  enqueue({ data: null, count: imported } as never)
  return supabase as unknown as SupabaseClient
}

beforeEach(() => {
  vi.clearAllMocks()
  readFetch.mockResolvedValue(RUNNING)
})

describe('underlagFetchMessage', () => {
  it('names the year, how far the fetch has come, why the year waits and what to do then', () => {
    // sv-SE groups thousands with a no-break space.
    expect(underlagFetchMessage(YEAR.name, RUNNING, 'lock').replace(/\s/g, ' ')).toBe(
      'Räkenskapsår 2024 kan inte låsas än. Underlagen från Fortnox hämtas just nu, 4 120 av 6 916 filer är genomgångna, ' +
        'och ett låst eller stängt år tar inte emot fler underlag. Lås året när hämtningen är klar.',
    )
    expect(underlagFetchMessage(YEAR.name, RUNNING, 'mark_closed')).toMatch(
      /kan inte markeras som avslutat än\..* Markera året som avslutat när hämtningen är klar\.$/,
    )
    expect(underlagFetchMessage(YEAR.name, RUNNING, 'year_end')).toMatch(
      /kan inte stängas med bokslut än\..* Gör bokslutet när hämtningen är klar\.$/,
    )
  })

  it('gives no number before one is known', () => {
    const none = { ...RUNNING, scanned: 0, total: 0 }
    expect(underlagFetchMessage(YEAR.name, none, 'lock')).toContain('Underlagen från Fortnox hämtas just nu, och ett låst')
    expect(underlagFetchMessage(YEAR.name, { ...none, state: 'expected' }, 'lock')).toContain(
      'Underlagen från Fortnox hämtas strax, av sig själva, och ett låst',
    )
  })
})

describe('underlagFetchHolding', () => {
  it('holds a year with verifikat from the previous program', async () => {
    const supabase = books(3)
    expect(await underlagFetchHolding(supabase, 'company-1', YEAR)).toEqual(RUNNING)
    expect(readFetch).toHaveBeenCalledWith(supabase, 'company-1')
  })

  it('counts the verifikat of that company, dated in that year', async () => {
    const { supabase, findCalls } = createTableMockSupabase({ imported_entries: { data: null, count: 3 } })
    expect(await underlagFetchHolding(supabase as unknown as SupabaseClient, 'company-1', YEAR)).toEqual(RUNNING)
    expect(findCalls('imported_entries', 'eq')).toContainEqual(['company_id', 'company-1'])
    expect(findCalls('imported_entries', 'gte')).toEqual([['entry_date', '2024-01-01']])
    expect(findCalls('imported_entries', 'lte')).toEqual([['entry_date', '2024-12-31']])
  })

  it('holds no year that only has verifikat booked here: no fetched file goes on one', async () => {
    expect(await underlagFetchHolding(books(0), 'company-1', YEAR)).toBeNull()
  })

  it('holds nothing when no fetch is on its way or one has stopped, and does not count then', async () => {
    for (const fetch of [null, { ...RUNNING, state: 'stopped' }]) {
      readFetch.mockResolvedValue(fetch)
      const from = vi.fn()
      expect(await underlagFetchHolding({ from } as unknown as SupabaseClient, 'company-1', YEAR)).toBeNull()
      expect(from).not.toHaveBeenCalled()
    }
  })

  it('throws when it cannot read, so no door locks a year on an answer it did not get', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } })
    await expect(underlagFetchHolding(supabase as never, 'company-1', YEAR)).rejects.toMatchObject({ code: '57014' })
    readFetch.mockRejectedValue(new Error('timeout'))
    await expect(underlagFetchHolding(supabase as never, 'company-1', YEAR)).rejects.toThrow('timeout')
  })
})

describe('assertUnderlagFetched', () => {
  it('refuses with its own code, the same sentence for a person, and where an agent can follow the fetch', async () => {
    const refusal = await assertUnderlagFetched(books(3), 'company-1', YEAR, 'lock').catch((err: Error) => err)
    expect(getStructuredError(refusal)).toMatchObject({
      code: 'PERIOD_UNDERLAG_FETCH_UNFINISHED',
      message_sv: underlagFetchMessage(YEAR.name, RUNNING, 'lock'),
      retryable: false,
      remediation: {
        tool: 'gnubok_connect_migration',
        args: { provider: 'fortnox' },
        description: expect.stringContaining('underlag.status'),
      },
    })
  })

  it('lets the year through when nothing holds it', async () => {
    readFetch.mockResolvedValue(null)
    await expect(assertUnderlagFetched(books(3), 'company-1', YEAR, 'lock')).resolves.toBeUndefined()
  })
})
