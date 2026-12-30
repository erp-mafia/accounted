import { describe, it, expect } from 'vitest'
import { compareIncompleteRows, compareTxRows, isInsideTxWindow, txSortOrder, type TxSort } from '../list-sort'

const NEWEST: TxSort = { column: 'date', direction: 'desc' }
const OLDEST: TxSort = { column: 'date', direction: 'asc' }
const SMALLEST: TxSort = { column: 'amount', direction: 'asc' }
const LARGEST: TxSort = { column: 'amount', direction: 'desc' }

const rows = [
  { id: 'a', date: '2026-03-01', amount: -500 },
  { id: 'b', date: '2026-01-15', amount: 1200 },
  { id: 'c', date: '2026-02-10', amount: -500 },
  { id: 'd', date: '2026-02-10', amount: 80 },
]
const order = (sort: TxSort) => [...rows].sort((x, y) => compareTxRows(x, y, sort)).map((r) => r.id)

describe('compareTxRows', () => {
  it('sorts by date both ways; same-date rows keep the caller order', () => {
    expect(order(NEWEST)).toEqual(['a', 'c', 'd', 'b'])
    expect(order(OLDEST)).toEqual(['b', 'c', 'd', 'a'])
  })

  it('sorts by signed amount both ways; equal amounts newest first', () => {
    expect(order(SMALLEST)).toEqual(['a', 'c', 'd', 'b'])
    expect(order(LARGEST)).toEqual(['b', 'd', 'a', 'c'])
  })

  it('compares öre amounts without float drift', () => {
    expect(compareTxRows({ date: '2026-01-01', amount: 0.1 + 0.2 }, { date: '2026-01-01', amount: 0.3 }, SMALLEST)).not.toBe(0)
    expect(compareTxRows({ date: '2026-01-01', amount: 10.07 }, { date: '2026-01-01', amount: 10.08 }, SMALLEST)).toBe(-1)
  })
})

describe('compareIncompleteRows', () => {
  const some = [
    { id: 'none', date: null, amount: null },
    { id: 'undated', date: null, amount: 40 },
    ...rows,
    { id: 'unread', date: '2026-02-20', amount: null },
  ]
  const incomplete = (sort: TxSort) => [...some].sort((x, y) => compareIncompleteRows(x, y, sort)).map((r) => r.id)

  it('is the same order, the rows without what is sorted on last whichever way, as they came', () => {
    expect(incomplete(NEWEST)).toEqual(['a', 'unread', 'c', 'd', 'b', 'none', 'undated'])
    expect(incomplete(OLDEST)).toEqual(['b', 'c', 'd', 'unread', 'a', 'none', 'undated'])
    expect(incomplete(SMALLEST)).toEqual(['a', 'c', 'undated', 'd', 'b', 'none', 'unread'])
    expect(incomplete(LARGEST)).toEqual(['b', 'd', 'undated', 'a', 'c', 'none', 'unread'])
  })
})

describe('txSortOrder', () => {
  it('orders the server window by the sort, then id', () => {
    expect(txSortOrder(NEWEST)).toEqual([
      { column: 'date', ascending: false },
      { column: 'id', ascending: true },
    ])
    expect(txSortOrder(SMALLEST)).toEqual([
      { column: 'amount', ascending: true },
      { column: 'id', ascending: true },
    ])
  })
})

describe('isInsideTxWindow', () => {
  it('keeps everything when the whole list is loaded', () => {
    expect(isInsideTxWindow(rows[0], null)).toBe(true)
  })

  it('newest first: rows on or after the edge date are inside', () => {
    const edge = { date: '2026-02-10', amount: 80, sort: NEWEST }
    expect(isInsideTxWindow({ date: '2026-03-01', amount: 0 }, edge)).toBe(true)
    expect(isInsideTxWindow({ date: '2026-02-10', amount: 0 }, edge)).toBe(true)
    expect(isInsideTxWindow({ date: '2026-01-15', amount: 0 }, edge)).toBe(false)
  })

  it('oldest first: rows newer than the edge are outside', () => {
    const edge = { date: '2026-02-10', amount: 80, sort: OLDEST }
    expect(isInsideTxWindow({ date: '2026-01-15', amount: 0 }, edge)).toBe(true)
    expect(isInsideTxWindow({ date: '2026-03-01', amount: 0 }, edge)).toBe(false)
  })

  it('by amount: judged on the amount, whatever the date', () => {
    const edge = { date: '2026-02-10', amount: -500, sort: SMALLEST }
    expect(isInsideTxWindow({ date: '2020-01-01', amount: -900 }, edge)).toBe(true)
    expect(isInsideTxWindow({ date: '2030-01-01', amount: -500 }, edge)).toBe(true)
    expect(isInsideTxWindow({ date: '2026-02-10', amount: 80 }, edge)).toBe(false)
  })
})
