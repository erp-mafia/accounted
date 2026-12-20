import { describe, expect, it } from 'vitest'
import { BOOK_PER_DAY_PARAM, bookPerDayHref, bulkBookable, isBookPerDayVisit, nextBookingDay } from '../book-per-day'

const row = (id: string, date: string, amount: number) => ({ id, date, amount })

describe('bookPerDayHref', () => {
  it('opens Bankrader on the account with the per-day marker', () => {
    expect(bookPerDayHref('acc-1')).toBe(`/transactions?source=acct:acc-1&${BOOK_PER_DAY_PARAM}=1`)
  })
})

describe('isBookPerDayVisit', () => {
  it('is a per-day visit with the marker and an account filter', () => {
    expect(isBookPerDayVisit('acct:acc-1', '1')).toBe(true)
  })

  it('is not one without the marker, or without one account', () => {
    expect(isBookPerDayVisit('acct:acc-1', null)).toBe(false)
    expect(isBookPerDayVisit('acct:acc-1', '0')).toBe(false)
    expect(isBookPerDayVisit('all', '1')).toBe(false)
    expect(isBookPerDayVisit('skatteverket', '1')).toBe(false)
    expect(isBookPerDayVisit('acct:', '1')).toBe(false)
    expect(isBookPerDayVisit(null, '1')).toBe(false)
  })
})

describe('bulkBookable', () => {
  it('takes two or more rows of one date and one direction', () => {
    expect(bulkBookable([row('a', '2026-12-01', 100), row('b', '2026-12-01', 50)])).toBe(true)
    expect(bulkBookable([row('a', '2026-12-01', -100), row('b', '2026-12-01', -50)])).toBe(true)
  })

  it('refuses one row, two dates or two directions', () => {
    expect(bulkBookable([row('a', '2026-12-01', 100)])).toBe(false)
    expect(bulkBookable([row('a', '2026-12-01', 100), row('b', '2026-12-02', 50)])).toBe(false)
    expect(bulkBookable([row('a', '2026-12-01', 100), row('b', '2026-12-01', -50)])).toBe(false)
  })
})

describe('nextBookingDay', () => {
  it('picks the oldest day, its incoming rows before its outgoing ones', () => {
    const rows = [
      row('late-in-1', '2026-12-03', 10),
      row('late-in-2', '2026-12-03', 20),
      row('early-out-1', '2026-12-01', -5),
      row('early-in-1', '2026-12-01', 30),
      row('early-out-2', '2026-12-01', -7),
      row('early-in-2', '2026-12-01', 40),
    ]
    expect(nextBookingDay(rows)).toEqual({ date: '2026-12-01', direction: 'in', kind: null, ids: ['early-in-1', 'early-in-2'] })
  })

  it('offers the outgoing rows once the incoming ones are booked, then the next day', () => {
    const rows = [row('out-1', '2026-12-01', -5), row('out-2', '2026-12-01', -7), row('next-1', '2026-12-02', 1), row('next-2', '2026-12-02', 2)]
    expect(nextBookingDay(rows)).toEqual({ date: '2026-12-01', direction: 'out', kind: null, ids: ['out-1', 'out-2'] })
    expect(nextBookingDay(rows.slice(2))).toEqual({ date: '2026-12-02', direction: 'in', kind: null, ids: ['next-1', 'next-2'] })
  })

  it('skips a day whose rows of a direction are one, and rows of 0 kr', () => {
    const rows = [
      row('alone-in', '2026-12-01', 10),
      row('alone-out', '2026-12-01', -10),
      row('zero', '2026-12-02', 0),
      row('zero-2', '2026-12-02', 0),
      row('pair-1', '2026-12-03', -1),
      row('pair-2', '2026-12-03', -2),
    ]
    expect(nextBookingDay(rows)).toEqual({ date: '2026-12-03', direction: 'out', kind: null, ids: ['pair-1', 'pair-2'] })
  })

  it('every set it offers is one the bulk book takes', () => {
    const rows = [row('a', '2026-12-05', 3), row('b', '2026-12-05', -3), row('c', '2026-12-05', 4)]
    const next = nextBookingDay(rows)!
    expect(bulkBookable(rows.filter((r) => next.ids.includes(r.id)))).toBe(true)
  })

  it('given the rows\' suggested templates, never puts a fee beside a payout: one set, one kind', () => {
    const kinds: Record<string, string | null> = { fee1: 'stripe_fees', fee2: 'stripe_fees', fee3: 'stripe_fees', payout1: 'transfer', payout2: 'transfer', unsure: null }
    const rows = [
      row('fee1', '2026-12-01', -8),
      row('payout1', '2026-12-01', -2000),
      row('fee2', '2026-12-01', -9),
      row('unsure', '2026-12-01', -50),
      row('payout2', '2026-12-01', -3000),
      row('fee3', '2026-12-01', -7),
    ]
    const next = nextBookingDay(rows, (r) => kinds[r.id] ?? null)
    expect(next).toEqual({ date: '2026-12-01', direction: 'out', kind: 'stripe_fees', ids: ['fee1', 'fee2', 'fee3'] })
    const rest = rows.filter((r) => !next!.ids.includes(r.id))
    expect(nextBookingDay(rest, (r) => kinds[r.id] ?? null)).toEqual({ date: '2026-12-01', direction: 'out', kind: 'transfer', ids: ['payout1', 'payout2'] })
  })

  it('leaves a row without a suggestion to be booked on its own', () => {
    const rows = [row('a', '2026-12-01', -1), row('b', '2026-12-01', -2)]
    expect(nextBookingDay(rows, () => null)).toBeNull()
  })

  it('is null when no day has two rows of one direction', () => {
    expect(nextBookingDay([])).toBeNull()
    expect(nextBookingDay([row('a', '2026-12-01', 10), row('b', '2026-12-02', 20)])).toBeNull()
  })
})
