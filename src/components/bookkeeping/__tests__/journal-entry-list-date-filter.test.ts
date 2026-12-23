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
  // The Från-Till pair both ranges use (Datum and Skapad).
  const fieldStart = SRC.indexOf('function DateRangeFilter(')
  const fieldBlock = SRC.slice(fieldStart, SRC.indexOf('const VerifikatRow = memo(', fieldStart))

  it('renders both bounds as date fields bound to the applied range', () => {
    expect(fieldStart).toBeGreaterThan(-1)
    expect(fieldBlock.match(/type="date"/g)).toHaveLength(1)
    expect(fieldBlock).toContain("{field('from')}")
    expect(fieldBlock).toContain("{field('to')}")
    expect(fieldBlock).not.toContain('type="text"')
    expect(fieldBlock).toContain("value={bound === 'from' ? from : to}")
    // The date range and the Skapad range each pass their own applied bounds.
    expect(SRC).toMatch(/label=\{t\('filter_section_date'\)\}\s+from=\{dateFrom\}\s+to=\{dateTo\}/)
    expect(SRC).toMatch(/label=\{t\('filter_section_created'\)\}\s+from=\{createdFrom\}\s+to=\{createdTo\}/)
  })

  it('keeps the bound while the text in a field is not a date, instead of widening the list', () => {
    // '' from the field applies only when the text left reads as a date
    // (empty, or a whole date under a cleared calendar).
    expect(fieldBlock).toContain("if (date !== '' || parseTypedDate(textOf(bound)) !== null) onBound(bound, date)")
    expect(fieldBlock).toContain('onChange={(e) => change(bound, e.target.value)}')
  })

  it('takes a bare year or year-month as the whole of it on leaving a field or Enter', () => {
    expect(fieldBlock).toContain('dateBoundFromShorthand(textOf(bound), bound)')
    expect(fieldBlock).toContain('onBlur={() => settle(bound)}')
    expect(fieldBlock).toContain("if (e.key === 'Enter') settle(bound)")
  })

  it('keeps no date parser of its own beside the shared field', () => {
    expect(SRC).not.toContain('normalizeDate')
    expect(SRC).not.toContain('dateFromInput')
  })
})
