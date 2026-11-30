import { describe, it, expect } from 'vitest'
import {
  monthCellLines,
  monthColumnLabels,
  monthGridAccounts,
  monthLongLabel,
  moveMonthGridCell,
  parseResultatrapportView,
  resolveMonthGridKey,
  splitAtResultAfterFinancial,
} from '../month-grid'
import type { ArrowKeyEventLike, OverlayProbeDocument } from '@/lib/hooks/detail-pager-guards'
import type { ResultatrapportMonthsGroup, ResultatrapportMonthsSubgroup } from '../resultatrapport-months'

const figures = { months: [0], total: 0 }
const row = (account_number: string) => ({ account_number, account_name: '', ...figures })
const block = (
  key: ResultatrapportMonthsSubgroup['key'],
  above: boolean,
  accounts: string[],
): ResultatrapportMonthsSubgroup => ({
  key,
  label: key,
  total_label: key,
  above_result_after_financial: above,
  rows: accounts.map(row),
  subtotal: figures,
})

describe('parseResultatrapportView', () => {
  it('opens the period view unless the per-month view was remembered', () => {
    expect(parseResultatrapportView('months')).toBe('months')
    expect(parseResultatrapportView('period')).toBe('period')
    expect(parseResultatrapportView(null)).toBe('period')
    expect(parseResultatrapportView('{"x":1}')).toBe('period')
  })
})

describe('monthColumnLabels', () => {
  it('names a calendar year by month only', () => {
    const months = ['2026-01', '2026-02', '2026-03', '2026-05', '2026-06', '2026-07', '2026-11']
    expect(monthColumnLabels(months, 'sv')).toEqual(['Jan', 'Feb', 'Mars', 'Maj', 'Juni', 'Juli', 'Nov'])
    expect(monthColumnLabels(['2026-01', '2026-05'], 'en')).toEqual(['Jan', 'May'])
  })

  it('carries the year on the first month and on January when the year crosses a new year', () => {
    const months = ['2025-07', '2025-08', '2025-12', '2026-01', '2026-06', '2026-07']
    expect(monthColumnLabels(months, 'sv')).toEqual(['Juli 2025', 'Aug', 'Dec', 'Jan 2026', 'Juni', 'Juli'])
  })

  it('writes a month in running text', () => {
    expect(monthLongLabel('2026-11', 'sv')).toBe('november 2026')
    expect(monthLongLabel('2026-11', 'en')).toBe('November 2026')
  })
})

describe('the grid order', () => {
  it('draws class 8 with the blocks above Resultat efter finansiella poster first', () => {
    const subgroups = [block('finansiella_poster', true, ['8310']), block('skatter', false, ['8910']), block('arets_resultat', false, ['8999'])]
    expect(splitAtResultAfterFinancial(subgroups).above.map((s) => s.key)).toEqual(['finansiella_poster'])
    const groups: ResultatrapportMonthsGroup[] = [
      { class: 3, class_label: '3', rows: [row('3001'), row('3740')], subtotal: figures },
      { class: 8, class_label: '8', rows: [row('8310'), row('8910'), row('8999')], subtotal: figures, subgroups },
    ]
    expect(monthGridAccounts(groups)).toEqual(['3001', '3740', '8310', '8910', '8999'])
  })
})

describe('moveMonthGridCell', () => {
  const accounts = ['3001', '5010', '6110']

  it('moves month with left and right and account with up and down', () => {
    expect(moveMonthGridCell({ account: '5010', month: 4 }, 'left', accounts, 12)).toEqual({ account: '5010', month: 3 })
    expect(moveMonthGridCell({ account: '5010', month: 4 }, 'right', accounts, 12)).toEqual({ account: '5010', month: 5 })
    expect(moveMonthGridCell({ account: '5010', month: 4 }, 'up', accounts, 12)).toEqual({ account: '3001', month: 4 })
    expect(moveMonthGridCell({ account: '5010', month: 4 }, 'down', accounts, 12)).toEqual({ account: '6110', month: 4 })
  })

  it('stays at the edges', () => {
    expect(moveMonthGridCell({ account: '3001', month: 0 }, 'left', accounts, 12)).toEqual({ account: '3001', month: 0 })
    expect(moveMonthGridCell({ account: '3001', month: 11 }, 'right', accounts, 12)).toEqual({ account: '3001', month: 11 })
    expect(moveMonthGridCell({ account: '3001', month: 0 }, 'up', accounts, 12)).toEqual({ account: '3001', month: 0 })
    expect(moveMonthGridCell({ account: '6110', month: 0 }, 'down', accounts, 12)).toEqual({ account: '6110', month: 0 })
    expect(moveMonthGridCell({ account: '9999', month: 0 }, 'down', accounts, 12)).toEqual({ account: '9999', month: 0 })
  })
})

describe('resolveMonthGridKey', () => {
  const quiet: OverlayProbeDocument = { querySelector: () => null, activeElement: null }
  const key = (k: string, overrides: Partial<ArrowKeyEventLike> = {}): ArrowKeyEventLike => ({
    key: k,
    defaultPrevented: false,
    isComposing: false,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    target: { tagName: 'BUTTON' },
    ...overrides,
  })

  it('maps the four arrows and Esc', () => {
    expect(resolveMonthGridKey(key('ArrowLeft'), quiet)).toBe('left')
    expect(resolveMonthGridKey(key('ArrowRight'), quiet)).toBe('right')
    expect(resolveMonthGridKey(key('ArrowUp'), quiet)).toBe('up')
    expect(resolveMonthGridKey(key('ArrowDown'), quiet)).toBe('down')
    expect(resolveMonthGridKey(key('Escape'), quiet)).toBe('close')
    expect(resolveMonthGridKey(key('Enter'), quiet)).toBeNull()
    expect(resolveMonthGridKey(key('constructor'), quiet)).toBeNull()
  })

  it('never takes a key while typing, with a modifier or under an open overlay', () => {
    expect(resolveMonthGridKey(key('ArrowUp', { target: { tagName: 'INPUT' } }), quiet)).toBeNull()
    expect(resolveMonthGridKey(key('ArrowLeft', { metaKey: true }), quiet)).toBeNull()
    expect(resolveMonthGridKey(key('Escape', { defaultPrevented: true }), quiet)).toBeNull()
    const overlay: OverlayProbeDocument = { querySelector: () => ({}), activeElement: null }
    expect(resolveMonthGridKey(key('Escape'), overlay)).toBeNull()
  })
})

describe('monthCellLines', () => {
  it('leaves out the verifikat the report leaves out and reads each line in the report sign', () => {
    const lines = [
      { journal_entry_id: 'a', debit: 0, credit: 1000.5 },
      { journal_entry_id: 'b', debit: 200.25, credit: 0 },
      { journal_entry_id: 'bokslut', debit: 34001.5, credit: 0 },
      { journal_entry_id: 'bokslut', debit: 0, credit: 1 },
    ]
    const result = monthCellLines(lines, new Set(['bokslut']))
    expect(result.lines.map((l) => [l.journal_entry_id, l.amount])).toEqual([
      ['a', 1000.5],
      ['b', -200.25],
    ])
    expect(result.leftOutVouchers).toBe(1)
  })
})
