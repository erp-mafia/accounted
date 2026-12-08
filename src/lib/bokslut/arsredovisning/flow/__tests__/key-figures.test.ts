import { describe, expect, it } from 'vitest'
import type { StatementRow } from '../../types'
import { incomeStatementKeyRows } from '../key-figures'

const row = (label: string, current: number | null, extra: Partial<StatementRow> = {}): StatementRow => ({
  label,
  current,
  previous: current === null ? null : current - 1,
  ...extra,
})

describe('incomeStatementKeyRows', () => {
  it('finds nettoomsättning, rörelseresultat and årets resultat among the printed rows', () => {
    const rows: StatementRow[] = [
      row('Rörelseintäkter, lagerförändringar m.m.', null, { is_heading: true }),
      row('Nettoomsättning', 1200000),
      row('Summa rörelseintäkter, lagerförändringar m.m.', 1200000, { is_total: true }),
      row('Rörelseresultat', 210000, { is_total: true }),
      row('Årets resultat', 160000, { is_total: true, semantic_key: 'income_statement_result' }),
    ]

    const figures = incomeStatementKeyRows(rows)

    expect(figures.revenue?.current).toBe(1200000)
    expect(figures.operatingResult?.current).toBe(210000)
    expect(figures.result?.current).toBe(160000)
  })

  it('leaves out a post the report does not print and never takes a heading', () => {
    const figures = incomeStatementKeyRows([row('Nettoomsättning', null, { is_heading: true })])

    expect(figures).toEqual({ revenue: undefined, operatingResult: undefined, result: undefined })
  })
})
