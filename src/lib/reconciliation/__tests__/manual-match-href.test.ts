import { describe, expect, it } from 'vitest'
import { manualMatchDate, skattekontoManualMatchHref, withManualMatch } from '../manual-match-href'
import { periodForWindow } from '@/lib/reports/report-drilldown'

const queryOf = (href: string) => new URLSearchParams(href.split('?')[1])

describe('the link to Matcha manuellt', () => {
  it('names the row it is about, so the view opens on the year that holds it', () => {
    // Met while booking in December: a row from May, and one from the year before.
    const years = [
      { id: '2026', period_start: '2026-01-01', period_end: '2026-12-31' },
      { id: '2025', period_start: '2025-01-01', period_end: '2025-12-31' },
    ]
    const yearOpened = (rowDate: string) => {
      const date = manualMatchDate(queryOf(skattekontoManualMatchHref(rowDate)))
      return date && periodForWindow(years, { fromDate: date, toDate: date })?.id
    }
    expect(yearOpened('2026-05-12')).toBe('2026')
    expect(yearOpened('2025-10-04')).toBe('2025')
  })

  it('opens the skattekonto in match mode', () => {
    const query = queryOf(skattekontoManualMatchHref('2026-05-12'))
    expect(query.get('account')).toBe('skattekonto')
    expect(query.get('mode')).toBe('match')
  })

  it('names no date when no row is known', () => {
    expect(skattekontoManualMatchHref()).toBe('/reconciliation?account=skattekonto&mode=match')
    expect(skattekontoManualMatchHref(null)).toBe('/reconciliation?account=skattekonto&mode=match')
    expect(manualMatchDate(queryOf(skattekontoManualMatchHref()))).toBeNull()
  })

  it('keeps the account when the view is entered from the overview, with the new row in place of an earlier one', () => {
    const overview = new URLSearchParams('account=bank%3A1&date=2025-01-31')
    expect(withManualMatch(overview).toString()).toBe('account=bank%3A1&date=2025-01-31&mode=match')
    expect(withManualMatch(overview, '2026-05-12').get('date')).toBe('2026-05-12')
    expect(overview.get('mode')).toBeNull()
  })

  it('drops a malformed date', () => {
    for (const bad of ['', '2026-5-1', 'null', '[object Object]', '2026-05-12T00:00:00Z']) {
      expect(manualMatchDate(new URLSearchParams({ date: bad }))).toBeNull()
    }
  })
})
