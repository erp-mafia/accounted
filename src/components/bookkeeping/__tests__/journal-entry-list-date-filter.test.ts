import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

/**
 * The verifikat filter's date range uses the app's date field (typed or
 * picked in a calendar, components/ui/input.tsx), not two text fields with a
 * parser of their own. The repo does not render components in tests, so pin
 * the source shape; the field's own reading is tested in
 * components/ui/__tests__/typed-date.test.ts.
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

  it('keeps no date parser of its own beside the shared field', () => {
    expect(SRC).not.toContain('normalizeDate')
    expect(SRC).not.toContain('dateFromInput')
  })
})
