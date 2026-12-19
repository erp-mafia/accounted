import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { NARROW_LINE_CLASS } from '../list-widths'

/**
 * Bankrader, "Alla" in a narrow list. Measured in Chrome with every kind of
 * row: the table was 116px wider than the screen at 360px, 86px at 390px, and
 * 78px on a 768px tablet, where the two menus leave the list about 400px. The
 * row's action lay in that part, and an underlag marker took the description's
 * whole place. The repo does not render components in tests, so the source
 * shape is pinned.
 */
const LIST = fs.readFileSync(path.resolve(__dirname, '../TransactionHistoryList.tsx'), 'utf8')
const BANK_ROW = LIST.slice(LIST.indexOf('function BankHistoryRow'), LIST.indexOf('function SkattekontoHistoryRow'))
const SKATTEKONTO_ROW = LIST.slice(LIST.indexOf('function SkattekontoHistoryRow'))

/** The line under the description: the date, then the status word and the marker. */
function narrowLine(row: string): string {
  const start = row.indexOf('<span className={NARROW_LINE_CLASS}>')
  expect(start).toBeGreaterThan(-1)
  return row.slice(start, row.indexOf('</td>', start))
}

describe('Alla in a narrow list', () => {
  it('goes by the width of the list, not of the screen: a tablet has the menus beside it', () => {
    expect(LIST).toContain('<div className="@container ')
    expect(BANK_ROW).toContain('className={DATE_CELL_CLASS}')
    expect(SKATTEKONTO_ROW).toContain('className={DATE_CELL_CLASS}')
    // A bare sm:, md: or lg: in a row asks the screen.
    for (const row of [BANK_ROW, SKATTEKONTO_ROW]) expect(row.match(/(?<![\w:@-])(?:max-)?(?:sm|md|lg|xl):/g)).toBeNull()
  })

  it('has no date column there, in the head or in the rows', () => {
    expect(LIST).toMatch(/const DATE_CELL_CLASS = cn\(TD_CLASS, 'hidden [^']*@xl:table-cell'\)/)
    expect(LIST).toContain("<th className={cn(TH_CLASS, 'hidden w-full @xl:table-cell')}>{t('th_description')}</th>")
  })

  it('says the date, the status word, the suggested invoice and the marker under the description', () => {
    const bank = narrowLine(BANK_ROW)
    expect(bank).toContain('{formatDate(transaction.date)}')
    expect(bank).toContain("t('ignored_badge')")
    expect(bank).toContain("t('private_badge')")
    expect(bank).toContain('{matchText}')
    expect(bank).toContain('{underlagMarker}')
    // The line wraps on the narrowest phones; the rest height of the rows' exit animation would cut it.
    expect(NARROW_LINE_CLASS).toMatch(/^row-collapsible \[--row-collapsible-max:/)

    const skattekonto = narrowLine(SKATTEKONTO_ROW)
    expect(skattekonto).toContain('{formatDate(row.transaktionsdatum)}')
    expect(skattekonto).toContain('{duplicateMarker}')
  })

  it('keeps the last column for the actions', () => {
    for (const word of ["t('posted')", "t('ignored_badge')", "t('private_badge')"]) {
      const column = BANK_ROW.slice(BANK_ROW.indexOf('inline-flex items-center justify-end gap-2'))
      const at = column.indexOf(word)
      expect(at, word).toBeGreaterThan(-1)
      expect(column.slice(column.lastIndexOf('<span', at), at)).toContain('hidden text-muted-foreground @xl:inline')
    }
  })
})
