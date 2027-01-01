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
  /** A verifikat's lines on the fond accounts and 881x, debit positive. `number` is its series and number. */
  function verifikat(id: string, date: string, number: string, balances: Record<string, number>, reversesId: string | null = null, sourceType = 'manual') {
    return Object.entries(balances).map(([account_number, balance]) => ({
      account_number,
      debit_amount: Math.max(0, balance),
      credit_amount: Math.max(0, -balance),
      journal_entries: {
        id,
        entry_date: date,
        voucher_series: number[0],
        voucher_number: Number(number.slice(1)),
        reverses_id: reversesId,
        source_type: sourceType,
      },
    }))
  }
  const load = (rows: TrialBalanceRow[], ...lines: Array<ReturnType<typeof verifikat>>) => {
    vi.mocked(fetchEntryLines).mockResolvedValue(lines.flat() as never)
    return loadFondMoves({} as SupabaseClient, 'company-1', 'period-1', 2026, rows)
  }
  beforeEach(() => {
    vi.mocked(fetchEntryLines).mockReset()
  })

  const held2021 = [fondRow('2121', 60_000, 0), fondRow('2120', 0, 60_000)]
  const move = { '2121': 60_000, '2120': -60_000 }
  const returned = { '2120': 60_000, '8819': -60_000 }

  it.each([
    ['on a later day', '2026-06-30', '2026-12-31'],
    ['on the same day', '2026-12-31', '2026-12-31'],
    // The app books its own bokslut in a series of its own.
    ['on the same day in another series', '2026-12-31', '2026-12-31', 'I1'],
  ])('reads a move when the återföring from the new account came after it, %s', async (_name, moved, back, number = 'A8') => {
    const found = await load(held2021, verifikat('return', back, number, returned), verifikat('move', moved, 'A7', move))
    expect(found).toEqual([{ from: '2121', to: '2120', amount: 60_000 }])
  })

  it('reads it beside the verifikat of the ingående balans', async () => {
    const found = await load(
      held2021,
      verifikat('ib', '2026-01-01', 'A1', { '2121': -60_000 }, null, 'opening_balance'),
      verifikat('move', '2026-06-30', 'A7', move),
      verifikat('return', '2026-12-31', 'A8', returned),
    )
    expect(found).toEqual([{ from: '2121', to: '2120', amount: 60_000 }])
  })

  it('takes only what was left of the fond held at the start of the year', async () => {
    const rows = [fondRow('2121', 100_000, 0), fondRow('2120', 0, 70_000)]
    const found = await load(
      rows,
      verifikat('part', '2026-03-31', 'A1', { '2121': 40_000, '8819': -40_000 }),
      verifikat('move', '2026-06-30', 'A3', { '2121': 60_000, '2120': -60_000 }),
    )
    expect(found).toEqual([{ from: '2121', to: '2120', amount: 60_000 }])
  })

  it('reads a move after an återföring that was undone by hand', async () => {
    const found = await load(
      held2021,
      verifikat('undone', '2026-02-01', 'A2', { '2120': -60_000, '8819': 60_000 }),
      verifikat('move', '2026-06-30', 'A3', move),
      verifikat('return', '2026-12-31', 'A4', returned),
    )
    expect(found).toEqual([{ from: '2121', to: '2120', amount: 60_000 }])
  })

  describe('leaves it to the balances', () => {
    const rows = ['2120', '2121', '2122', '2125', '2126', '2130'].map((account) => fondRow(account, 60_000, 60_000))
    const wrongFond = { '2121': 60_000, '8819': -60_000 }
    const putRight = { '2120': 60_000, '2121': -60_000 }

    it.each([
      ['a move and its storno', [verifikat('move', '2026-06-30', 'A1', move), verifikat('storno', '2026-07-01', 'A2', { '2121': -60_000, '2120': 60_000 }, 'move')]],
      ['a move and its way back booked by hand', [verifikat('move', '2026-06-30', 'A1', move), verifikat('back', '2026-07-01', 'A2', putRight)]],
      ['a renewal on this year\'s fond', [verifikat('renewal', '2026-12-31', 'A1', { '2120': 60_000, '2126': -60_000 })]],
      ['an återföring and an avsättning in one verifikat', [verifikat('both', '2026-06-30', 'A1', { '2120': 60_000, '8819': -60_000, '8811': 80_000, '2125': -80_000 })]],
      ['an återföring on the wrong fond put right', [verifikat('wrong', '2026-06-30', 'A1', wrongFond), verifikat('right', '2026-07-31', 'A2', putRight)]],
      ['an avsättning on the wrong fond moved on', [verifikat('avsattning', '2026-06-29', 'A1', { '8811': 80_000, '2120': -80_000 }), verifikat('on', '2026-06-30', 'A2', { '2120': 80_000, '2125': -80_000 })]],
      ['a move undone beside an avsättning', [verifikat('move', '2026-06-30', 'A1', putRight), verifikat('undone', '2026-07-31', 'A2', { '2121': 60_000, '2120': -60_000, '8811': 80_000, '2126': -80_000 })]],
      [
        'an återföring and an avsättning of the same amount on the same result account',
        [
          verifikat('both', '2026-06-30', 'A1', { '2121': 60_000, '8810': -60_000 }),
          verifikat('both', '2026-06-30', 'A1', { '8810': 60_000, '2120': -60_000 }),
        ],
      ],
      ['a verifikat with several fonder', [verifikat('mixed', '2026-06-30', 'A1', { '2120': 60_000, '2121': 60_000, '8819': -60_000, '2122': -60_000 })]],
      ['a move beside an avsättning', [verifikat('mixed', '2026-06-30', 'A1', { '2120': 60_000, '2130': -60_000, '8811': 80_000, '2125': -80_000 })]],
    ])('%s', async (_name, lines) => {
      expect(await load(rows, ...lines)).toEqual([])
    })

    it('an återföring on a wrong account that held nothing, put right', async () => {
      const found = await load(
        [fondRow('2120', 60_000, 0), fondRow('2121', 0, 60_000)],
        verifikat('wrong', '2026-06-30', 'A1', wrongFond),
        verifikat('right', '2026-07-31', 'A2', putRight),
      )
      expect(found).toEqual([])
    })
  })

  it('leaves out a move of what was set aside during the year', async () => {
    const found = await load(
      [fondRow('2125', 0, 80_000), fondRow('2124', 0, 80_000)],
      verifikat('avsattning', '2026-06-30', 'A1', { '2125': -80_000, '8811': 80_000 }),
      verifikat('to-start-year', '2026-07-31', 'A2', { '2125': 80_000, '2124': -80_000 }),
    )
    expect(found).toEqual([])
  })

  it('reads no verifikat when nothing was put on another year\'s fond', async () => {
    const rows = [fondRow('2126', 0, 80_000), fondRow('2110', 0, 10_000), fondRow('2120', 60_000, 0), fondRow('1930', 0, 500)]
    expect(await load(rows)).toEqual([])
    expect(fetchEntryLines).not.toHaveBeenCalled()
  })
})
