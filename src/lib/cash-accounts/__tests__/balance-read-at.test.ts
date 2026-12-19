import { describe, expect, it } from 'vitest'
import { oldestBalanceRead } from '../balance-read-at'

const read = (balance_updated_at: string | null) => ({ balance_updated_at })

describe('oldestBalanceRead', () => {
  it('a sum is as old as its oldest part', () => {
    expect(
      oldestBalanceRead([read('2026-12-19T11:31:00Z'), read('2026-12-18T20:05:00Z'), read('2026-12-19T06:00:00Z')]),
    ).toBe('2026-12-18T20:05:00Z')
  })

  it('compares instants, not text: offsets differ between writers', () => {
    expect(oldestBalanceRead([read('2026-12-19T00:30:00+01:00'), read('2026-12-18T23:45:00Z')])).toBe(
      '2026-12-19T00:30:00+01:00',
    )
  })

  it('claims no time when one part has none, or an unreadable one', () => {
    expect(oldestBalanceRead([read('2026-12-19T11:31:00Z'), read(null)])).toBeNull()
    expect(oldestBalanceRead([read('2026-12-19T11:31:00Z'), read('nyss')])).toBeNull()
  })

  it('nothing summed has no time', () => {
    expect(oldestBalanceRead([])).toBeNull()
  })
})
