import { describe, it, expect } from 'vitest'
import { MAX_STATEMENT_DAY_ROWS, closingStatementBalance, readStatementBalance } from '../statement-balance'

describe('closingStatementBalance', () => {
  it('takes the last row of the newest day whatever order the rows come in', () => {
    // Northmill 2026-12-01: 16 000,00 -10 000 -139 = 6 345,55 (the file lists them in either order).
    const rows = [
      { date: '2026-11-23', amount: 16000.00, balance_after: 16000.00 },
      { date: '2026-12-01', amount: -139, balance_after: 16345.55 },
      { date: '2026-12-01', amount: -10000, balance_after: 6345.55 },
    ]
    expect(closingStatementBalance(rows)).toEqual({ balance: 6345.55, date: '2026-12-01' })
    expect(closingStatementBalance([...rows].reverse())).toEqual({ balance: 6345.55, date: '2026-12-01' })
  })

  it('accepts numeric strings from the database', () => {
    expect(closingStatementBalance([{ date: '2026-12-01', amount: '-139.00', balance_after: '6345.55' }])).toEqual({ balance: 6345.55, date: '2026-12-01' })
  })

  it('gives up when the day does not close on one row or carries no saldo', () => {
    expect(closingStatementBalance([
      { date: '2026-12-01', amount: -1, balance_after: 10 },
      { date: '2026-12-01', amount: -1, balance_after: 20 },
    ])).toBeNull()
    expect(closingStatementBalance([{ date: '2026-12-01', amount: -1, balance_after: null }])).toBeNull()
    expect(closingStatementBalance([])).toBeNull()
  })

  it('gives up when the rows do not form one chain: a cycle beside a separate movement', () => {
    // 0 → 100 → 0 and, apart from it, 500 → 550: no ordering connects all three rows.
    const rows = [
      { date: '2026-12-01', amount: 100, balance_after: 100 },
      { date: '2026-12-01', amount: -100, balance_after: 0 },
      { date: '2026-12-01', amount: 50, balance_after: 550 },
    ]
    expect(closingStatementBalance(rows)).toBeNull()
    expect(closingStatementBalance([...rows].reverse())).toBeNull()
  })

  it('keeps each row: two identical rows are two moves, not one', () => {
    // Two rows 0 → 100 cannot both happen in one chain.
    expect(closingStatementBalance([
      { date: '2026-12-01', amount: 100, balance_after: 100 },
      { date: '2026-12-01', amount: 100, balance_after: 100 },
    ])).toBeNull()
  })

  it('follows a chain that passes the same balance twice', () => {
    // 0 → 100 → 0 → 100 → 150, listed out of order.
    expect(closingStatementBalance([
      { date: '2026-12-01', amount: 50, balance_after: 150 },
      { date: '2026-12-01', amount: -100, balance_after: 0 },
      { date: '2026-12-01', amount: 100, balance_after: 100 },
      { date: '2026-12-01', amount: 100, balance_after: 100 },
    ])).toEqual({ balance: 150, date: '2026-12-01' })
  })
})

describe('a newest day with a row without saldo', () => {
  it('gives no balance: the row without one may be the last of the day', () => {
    // From 1 000: -100 (saldo 900), then -50 without a saldo, so the day closes at 850, not 900.
    expect(closingStatementBalance([
      { date: '2026-12-01', amount: -100, balance_after: 900 },
      { date: '2026-12-01', amount: -50, balance_after: null },
    ])).toBeNull()
  })

  it('still reads an older day ignoring rows of other days without saldo', () => {
    expect(closingStatementBalance([
      { date: '2026-11-30', amount: 5, balance_after: null },
      { date: '2026-12-01', amount: -100, balance_after: 900 },
    ])).toEqual({ balance: 900, date: '2026-12-01' })
  })

  it('gives no balance when a later day has rows without saldo: the account moved after it', () => {
    expect(closingStatementBalance([
      { date: '2026-12-01', amount: -100, balance_after: 900 },
      { date: '2026-12-02', amount: -50, balance_after: null },
    ])).toBeNull()
  })
})

/** A stand-in for the reads: the newest saldo date, a row after it, then the day's rows page by page. */
function fakeSupabase({ date = '2026-12-01', dateError = null, later = null as string | null, laterError = null, rowsError = null, dayRows = [] as Array<{ amount: number; balance_after: number | null }> } = {}) {
  const ranges: Array<[number, number]> = []
  const from = () => {
    let range: [number, number] | null = null
    let after = false
    const builder: Record<string, unknown> = {}
    for (const m of ['select', 'eq', 'not', 'order', 'limit']) builder[m] = () => builder
    builder.gt = () => { after = true; return builder }
    builder.maybeSingle = async () =>
      after ? { data: later ? { date: later } : null, error: laterError } : { data: date ? { date } : null, error: dateError }
    builder.range = (a: number, b: number) => { range = [a, b]; ranges.push(range); return builder }
    builder.then = (resolve: (v: unknown) => void) => {
      const [a, b] = range ?? [0, 0]
      resolve({ data: rowsError ? null : dayRows.slice(a, b + 1).map((r) => ({ date, ...r })), error: rowsError })
    }
    return builder
  }
  return { supabase: { from } as never, ranges }
}

describe('readStatementBalance', () => {
  it('reads every row of a day past one page before choosing the last', async () => {
    // 1 201 rows of +1: the closing saldo is 1 201, which a first page of 1 000 would miss.
    const dayRows = Array.from({ length: 1201 }, (_, i) => ({ amount: 1, balance_after: i + 1 }))
    const { supabase, ranges } = fakeSupabase({ dayRows })
    expect(await readStatementBalance(supabase, 'c', 'a')).toEqual({ balance: 1201, date: '2026-12-01' })
    expect(ranges).toEqual([[0, 999], [1000, 1999]])
  })

  it('infers no balance from a day larger than it reads', async () => {
    const dayRows = Array.from({ length: MAX_STATEMENT_DAY_ROWS + 1 }, (_, i) => ({ amount: 1, balance_after: i + 1 }))
    const { supabase } = fakeSupabase({ dayRows })
    expect(await readStatementBalance(supabase, 'c', 'a')).toBeNull()
  })

  it('reads a day of exactly the cap as complete, checking one row past it', async () => {
    const dayRows = Array.from({ length: MAX_STATEMENT_DAY_ROWS }, (_, i) => ({ amount: 1, balance_after: i + 1 }))
    const { supabase, ranges } = fakeSupabase({ dayRows })
    expect(await readStatementBalance(supabase, 'c', 'a')).toEqual({ balance: MAX_STATEMENT_DAY_ROWS, date: '2026-12-01' })
    expect(ranges.at(-1)).toEqual([MAX_STATEMENT_DAY_ROWS, MAX_STATEMENT_DAY_ROWS])
  })

  it('throws a failed read so the caller logs it', async () => {
    await expect(readStatementBalance(fakeSupabase({ dateError: { message: 'timeout' } as never }).supabase, 'c', 'a')).rejects.toThrow(/timeout/)
    await expect(readStatementBalance(fakeSupabase({ rowsError: { message: 'gone' } as never, dayRows: [{ amount: 1, balance_after: 1 }] }).supabase, 'c', 'a')).rejects.toThrow(/gone/)
  })

  it('answers no balance when a row without saldo is dated after the newest saldo day', async () => {
    const dayRows = [{ amount: -100, balance_after: 900 }]
    expect(await readStatementBalance(fakeSupabase({ dayRows }).supabase, 'c', 'a')).toEqual({ balance: 900, date: '2026-12-01' })
    expect(await readStatementBalance(fakeSupabase({ dayRows, later: '2026-12-02' }).supabase, 'c', 'a')).toBeNull()
    await expect(readStatementBalance(fakeSupabase({ dayRows, laterError: { message: 'later gone' } as never }).supabase, 'c', 'a')).rejects.toThrow(/later gone/)
  })

  it('answers no balance when no row carries a saldo', async () => {
    expect(await readStatementBalance(fakeSupabase({ date: '' }).supabase, 'c', 'a')).toBeNull()
  })
})
