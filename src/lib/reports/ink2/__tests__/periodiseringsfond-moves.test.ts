import type { SupabaseClient } from '@supabase/supabase-js'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/bookkeeping/entry-lines', () => ({ fetchEntryLines: vi.fn() }))

import { fetchEntryLines } from '@/lib/bookkeeping/entry-lines'
import { loadFondMoves } from '../periodiseringsfond-moves'
import type { TrialBalanceRow } from '@/types'

describe('loadFondMoves', () => {
  /** A fond account's row: what it held at the year's start, and what the year put on it. */
  function fondRow(accountNumber: string, opening: number, credited: number): TrialBalanceRow {
    return {
      account_number: accountNumber,
      account_name: accountNumber,
      account_class: 2,
      opening_debit: 0,
      opening_credit: opening,
      period_debit: 0,
      period_credit: credited,
      closing_debit: 0,
      closing_credit: opening + credited,
    }
  }
  /** A verifikat's lines on the fond accounts, debit positive. */
  function verifikat(id: string, date: string, balances: Record<string, number>, reversesId: string | null = null) {
    return Object.entries(balances).map(([account_number, balance]) => ({
      account_number,
      debit_amount: Math.max(0, balance),
      credit_amount: Math.max(0, -balance),
      journal_entries: { id, entry_date: date, voucher_number: 1, reverses_id: reversesId },
    }))
  }
  const held2021 = [fondRow('2121', 60_000, 0), fondRow('2120', 0, 60_000)]
  const load = (rows: TrialBalanceRow[], lines: ReturnType<typeof verifikat> = []) => {
    vi.mocked(fetchEntryLines).mockResolvedValue(lines as never)
    return loadFondMoves({} as SupabaseClient, 'company-1', 'period-1', 2026, rows)
  }
  beforeEach(() => {
    vi.mocked(fetchEntryLines).mockReset()
  })

  it('reads a move, and not the återföring after it', async () => {
    const lines = [
      ...verifikat('return', '2026-12-31', { '2120': 60_000, '8819': -60_000 }),
      ...verifikat('move', '2026-06-30', { '2121': 60_000, '2120': -60_000 }),
    ]
    expect(await load(held2021, lines)).toEqual([{ from: '2121', to: '2120', amount: 60_000 }])
  })

  it('lists several in the order they were booked', async () => {
    const lines = [
      ...verifikat('second', '2026-07-01', { '2120': 60_000, '2122': -60_000 }),
      ...verifikat('first', '2026-06-30', { '2121': 50_000, '2123': 10_000, '2120': -60_000 }),
    ]
    const rows = [fondRow('2121', 50_000, 0), fondRow('2123', 10_000, 0), fondRow('2120', 0, 60_000), fondRow('2122', 0, 60_000)]
    expect(await load(rows, lines)).toEqual([
      { from: '2121', to: '2120', amount: 50_000 },
      { from: '2123', to: '2120', amount: 10_000 },
      { from: '2120', to: '2122', amount: 60_000 },
    ])
  })

  it('leaves out a move that was reversed, an avsättning put right and one booked net on this year\'s fond', async () => {
    const lines = [
      ...verifikat('move', '2026-06-30', { '2121': 60_000, '2120': -60_000 }),
      ...verifikat('storno', '2026-07-01', { '2121': -60_000, '2120': 60_000 }, 'move'),
      ...verifikat('wrong', '2026-12-30', { '2125': -80_000, '8811': 80_000 }),
      ...verifikat('put-right', '2026-12-31', { '2125': 80_000, '8811': -80_000 }, 'wrong'),
      ...verifikat('renewal', '2026-12-31', { '2121': 40_000, '2126': -40_000 }),
    ]
    expect(await load([...held2021, fondRow('2125', 0, 80_000), fondRow('2126', 0, 40_000)], lines)).toEqual([])
  })

  it('takes an återföring and an avsättning in one verifikat for what they are', async () => {
    const rows = [fondRow('2120', 60_000, 0), fondRow('2125', 0, 80_000)]
    const both = verifikat('both', '2026-06-30', { '2120': 60_000, '8819': -60_000, '8811': 80_000, '2125': -80_000 })
    expect(await load(rows, both)).toEqual([])
  })

  it('reads the move in a verifikat that also books an återföring', async () => {
    const rows = [fondRow('2120', 40_000, 0), fondRow('2121', 60_000, 0), fondRow('2122', 0, 60_000)]
    const mixed = verifikat('mixed', '2026-06-30', { '2120': 40_000, '8819': -40_000, '2121': 60_000, '2122': -60_000 })
    expect(await load(rows, mixed)).toEqual([{ from: '2121', to: '2122', amount: 60_000 }])
  })

  it('does not call it a move when an återföring booked on the wrong fond is put right', async () => {
    const rows = [fondRow('2120', 50_000, 0), fondRow('2121', 50_000, 50_000)]
    const lines = [
      ...verifikat('wrong-fond', '2026-06-30', { '2121': 50_000, '8819': -50_000 }),
      ...verifikat('put-right', '2026-07-31', { '2120': 50_000, '2121': -50_000 }),
    ]
    expect(await load(rows, lines)).toEqual([])
  })

  it('leaves out a move of what was set aside during the year', async () => {
    const rows = [fondRow('2125', 0, 80_000), fondRow('2124', 0, 80_000)]
    const lines = [
      ...verifikat('avsattning', '2026-06-30', { '2125': -80_000, '8811': 80_000 }),
      ...verifikat('to-start-year', '2026-07-31', { '2125': 80_000, '2124': -80_000 }),
    ]
    expect(await load(rows, lines)).toEqual([])
  })

  it('reads no verifikat when nothing was put on another year\'s fond', async () => {
    expect(await load([fondRow('2126', 0, 80_000), fondRow('2110', 0, 10_000), fondRow('2120', 60_000, 0), fondRow('1930', 0, 500)])).toEqual([])
    expect(fetchEntryLines).not.toHaveBeenCalled()
  })
})
