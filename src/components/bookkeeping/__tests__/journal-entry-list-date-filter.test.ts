import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

/**
 * The verifikat filter's date range uses the app's date field (typed or
 * picked in a calendar, components/ui/input.tsx), not two text fields with a
 * parser of their own. The repo does not render components in tests, so pin
 * the source shape; the field's own reading is tested in
 * components/ui/__tests__/typed-date.test.ts and the year and year-month
 * shorthand in lib/bookkeeping/__tests__/verifikat-list-query.test.ts.
 */
describe('JournalEntryList date filter', () => {
  const SRC = fs.readFileSync(path.resolve(__dirname, '../JournalEntryList.tsx'), 'utf8')
  const start = SRC.indexOf("t('filter_section_date')")
  const block = SRC.slice(start, SRC.indexOf("t('clear_date_filter')", start))

  it('renders both bounds as date fields bound to the applied range', () => {
    expect(start).toBeGreaterThan(-1)
    expect(block.match(/type="date"/g)).toHaveLength(2)
    expect(block).not.toContain('type="text"')
    expect(block).toContain('value={dateFrom}')
    expect(block).toContain('value={dateTo}')
  })

  it('keeps the bound while the text in a field is not a date, instead of widening the list', () => {
    // '' from the field applies only when the text left reads as a date
    // (empty, or a whole date under a cleared calendar).
    expect(SRC).toContain("if (date !== '' || parseTypedDate(text) !== null) setDateBound(bound, date)")
    expect(block).toContain("onChange={(e) => changeDateBound('from', e.target.value)}")
    expect(block).toContain("onChange={(e) => changeDateBound('to', e.target.value)}")
  })

  it('takes a bare year or year-month as the whole of it on leaving a field or Enter', () => {
    expect(SRC).toContain('dateBoundFromShorthand(text, bound)')
    for (const bound of ['from', 'to']) {
      expect(block).toContain(`onBlur={() => settleDateShorthand('${bound}')}`)
      expect(block).toContain(`if (e.key === 'Enter') settleDateShorthand('${bound}')`)
    }
  })

  it('keeps no date parser of its own beside the shared field', () => {
    expect(SRC).not.toContain('normalizeDate')
    expect(SRC).not.toContain('dateFromInput')
  })
})
