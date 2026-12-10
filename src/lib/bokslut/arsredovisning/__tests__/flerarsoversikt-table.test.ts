/**
 * The flerårsöversikt as a table (flerarsoversiktTable), the one layout the
 * PDFs, the screens and the iXBRL document print: one row per key figure
 * under its heading, one column per year, the newest year first. The values
 * are the report's own; only their place in the table moves.
 */
import { describe, expect, it } from 'vitest'
import { FLERARSOVERSIKT_FIGURE_LABELS, flerarsoversiktFigures, flerarsoversiktTable } from '../flerarsoversikt-table'
import type { FlerarsoversiktRow } from '../types'

// Oldest first, as build-data gives them.
const K2_ROWS: FlerarsoversiktRow[] = [
  { year: '2023', net_revenue: 0, result_after_financial: -1_500, soliditet_pct: null },
  { year: '2024', net_revenue: 400, result_after_financial: 400, soliditet_pct: 98.4 },
  { year: '2025', net_revenue: 2_650_500, result_after_financial: -4_684, soliditet_pct: 81.6 },
  { year: '2026', net_revenue: 3_100_000, result_after_financial: 210_000, soliditet_pct: 42 },
]

describe('flerarsoversiktTable', () => {
  it('puts the years in the columns, the newest first', () => {
    expect(flerarsoversiktTable(K2_ROWS).years).toEqual(['2026', '2025', '2024', '2023'])
  })

  it('puts the key figures in the rows, under the report headings, each year under its column', () => {
    const table = flerarsoversiktTable(K2_ROWS)
    expect(table.rows.map((row) => [row.label, row.percent, row.values])).toEqual([
      ['Nettoomsättning', false, [3_100_000, 2_650_500, 400, 0]],
      ['Resultat efter finansiella poster', false, [210_000, -4_684, 400, -1_500]],
      ['Soliditet (%)', true, [42, 81.6, 98.4, null]],
    ])
  })

  it('adds balansomslutning before soliditet when a year carries it, null for a year without', () => {
    const rows = K2_ROWS.map((row, index) => (index === 0 ? row : { ...row, balance_sheet_total: index * 1_000 }))
    const table = flerarsoversiktTable(rows)
    expect(table.rows.map((row) => row.figure)).toEqual([
      'net_revenue',
      'result_after_financial',
      'balance_sheet_total',
      'soliditet',
    ])
    expect(table.rows[2]).toEqual({
      figure: 'balance_sheet_total',
      label: 'Balansomslutning',
      percent: false,
      values: [3_000, 2_000, 1_000, null],
    })
  })

  it('gives a table of one column for a first year, and of no columns for no years', () => {
    const first = flerarsoversiktTable(K2_ROWS.slice(0, 1))
    expect(first.years).toEqual(['2023'])
    expect(first.rows.map((row) => row.values)).toEqual([[0], [-1_500], [null]])
    const none = flerarsoversiktTable([])
    expect(none.years).toEqual([])
    expect(none.rows.map((row) => row.values)).toEqual([[], [], []])
  })

  it('leaves the rows it is given in their order', () => {
    const rows = K2_ROWS.map((row) => ({ ...row }))
    flerarsoversiktTable(rows)
    expect(rows).toEqual(K2_ROWS)
  })
})

describe('flerarsoversiktFigures', () => {
  it('lists the K2 figures, and balansomslutning in its place when asked', () => {
    expect(flerarsoversiktFigures(false).map((figure) => FLERARSOVERSIKT_FIGURE_LABELS[figure])).toEqual([
      'Nettoomsättning',
      'Resultat efter finansiella poster',
      'Soliditet (%)',
    ])
    expect(flerarsoversiktFigures(true).map((figure) => FLERARSOVERSIKT_FIGURE_LABELS[figure])).toEqual([
      'Nettoomsättning',
      'Resultat efter finansiella poster',
      'Balansomslutning',
      'Soliditet (%)',
    ])
  })
})
