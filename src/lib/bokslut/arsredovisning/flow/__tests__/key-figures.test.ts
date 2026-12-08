import { describe, expect, it } from 'vitest'
import type { StatementRow } from '../../types'
import { cashAtYearEnd, incomeStatementKeyRows } from '../key-figures'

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

describe('cashAtYearEnd', () => {
  it('reads kassa och bank from the sum the balansräkning prints, never the heading of the same name', () => {
    const assets: StatementRow[] = [
      row('Kassa och bank', null, { is_heading: true, indent: 1 }),
      row('Kassa och bank', 742300, { indent: 2 }),
      row('Summa kassa och bank', 742300, { is_total: true, indent: 1 }),
      row('Summa omsättningstillgångar', 942690, { is_total: true }),
    ]

    expect(cashAtYearEnd(assets)).toBe(742300)
  })

  it('is null when the report prints no kassa och bank', () => {
    expect(cashAtYearEnd([row('Summa omsättningstillgångar', 1000, { is_total: true })])).toBeNull()
  })
})
