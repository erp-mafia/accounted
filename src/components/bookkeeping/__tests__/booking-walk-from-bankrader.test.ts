import { beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const { swrMutate } = vi.hoisted(() => ({ swrMutate: vi.fn(async (..._args: unknown[]) => []) }))
vi.mock('swr', () => ({ mutate: (...args: unknown[]) => swrMutate(...args) }))

import { forgetToBookRows, isToBookCacheKey, TO_BOOK_CACHE_PREFIX } from '../to-book-cache'

/**
 * The booking screen opened from Bankrader steps through Att bokföra's bank
 * rows: Bankrader's doors drop Att bokföra's cached read, so the screen reads
 * the rows open now, and the walk waits until every read that decides where
 * a row opens has answered. Every other door keeps the walk it had.
 */
const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, rel), 'utf8')
const ROWS_SRC = read('../use-to-book-rows.ts')
const SCREEN_SRC = read('../BookingScreen.tsx')
const BANK_PAGE_SRC = read('../../../app/(dashboard)/transactions/page.tsx')

describe("Att bokföra's cached read", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('is every key of the read, a string or an array headed by one, and nothing else', () => {
    expect(isToBookCacheKey(`${TO_BOOK_CACHE_PREFIX}bank-rows`)).toBe(true)
    expect(isToBookCacheKey([`${TO_BOOK_CACHE_PREFIX}suggestions`, 'company-1', '3:123'])).toBe(true)
    expect(isToBookCacheKey('/api/transactions')).toBe(false)
    expect(isToBookCacheKey(['booking-screen:proposal', 'tx-1'])).toBe(false)
    expect(isToBookCacheKey(`x${TO_BOOK_CACHE_PREFIX}bank-rows`)).toBe(false)
    expect(isToBookCacheKey(null)).toBe(false)
    expect(isToBookCacheKey(undefined)).toBe(false)
    expect(isToBookCacheKey([])).toBe(false)
  })

  it('holds every key the read uses under the one prefix', () => {
    const keys = [...ROWS_SRC.matchAll(/^const \w+_KEY = (.+)$/gm)].map((m) => m[1])
    expect(keys.length).toBeGreaterThanOrEqual(6)
    for (const key of keys) expect(key).toMatch(/^`\$\{TO_BOOK_CACHE_PREFIX\}[a-z-]+`$/)
    expect(ROWS_SRC).not.toContain("'to-book:")
  })

  it('is dropped with the reads in flight forgotten too, so the next screen that reads it reads the rows as they are', () => {
    forgetToBookRows()
    expect(swrMutate).toHaveBeenCalledTimes(1)
    // SWR clears a key's in-flight markers only when the mutation revalidates
    // (its default): an options argument that turns that off must not come back.
    expect(swrMutate.mock.calls[0]).toEqual([isToBookCacheKey, undefined])
  })
})

describe("Bankrader's doors into the booking screen", () => {
  it('each drop the cached read before opening the screen', () => {
    const doors = [...BANK_PAGE_SRC.matchAll(/bookingScreenHref\(\{/g)].map((m) => m.index ?? 0)
    expect(doors).toHaveLength(4)
    for (const at of doors) {
      const before = BANK_PAGE_SRC.slice(0, at)
      const opens = Math.max(before.lastIndexOf('function '), before.lastIndexOf('if ('))
      expect(before.lastIndexOf('forgetToBookRows()')).toBeGreaterThan(opens)
    }
  })
})

describe('the walk on the booking screen', () => {
  it('reads where it walks from the return address alone (bookingWalkOfBack)', () => {
    expect(SCREEN_SRC).toContain('const source = useMemo(() => bookingWalkOfBack(back), [back])')
    expect(SCREEN_SRC).not.toContain('toBookViewOfBack')
  })

  it('builds the walk, its neighbours and where Bokför leads from bookingWalkRows only, keeping the last settled rows from Bankrader', () => {
    const walkHook = SCREEN_SRC.slice(SCREEN_SRC.indexOf('function useBookingWalk('), SCREEN_SRC.indexOf('function useRowProposal('))
    expect(walkHook).toContain('if (fromBankRows && read.settled && lastSettled !== read.rows) setLastSettled(read.rows)')
    expect(walkHook).toContain('const rows = source ? bookingWalkRows(source.from, read, lastSettled) : read.rows')
    // Nothing in the walk reads the rows as read past bookingWalkRows.
    expect(walkHook.match(/read\.rows/g)).toHaveLength(3)
    expect(walkHook).not.toMatch(/const \{[^}]*\brows\b[^}]*\} = read/)
  })

  it("keeps J, K and Esc off a row opened with an account or a proposal picked in Bankrader's picker", () => {
    expect(SCREEN_SRC).toContain('const [touched, setTouched] = useState(account !== null || picked)')
  })

  it('knows where a row opens only once the rows, their documents, their suggestions and the ledger have answered', () => {
    const settled = ROWS_SRC.slice(ROWS_SRC.indexOf('const settled ='), ROWS_SRC.indexOf('return {', ROWS_SRC.indexOf('const settled =')))
    for (const part of [
      'enabled',
      'bankRows !== undefined',
      '!bank.error',
      'docs.data !== undefined',
      '!docs.error',
      'explained.data !== undefined',
      '(bankRows.length === 0 || suggested.data !== undefined)',
    ]) {
      expect(settled).toContain(part)
    }
  })
})
