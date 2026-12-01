import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, rel), 'utf8')
const TO_BOOK = read('../ToBookList.tsx')
const NOTICE = read('../../transactions/PreviousSystemRowsNotice.tsx')

/**
 * Att bokföra's attention line. The repo does not render components in
 * tests, so the source shape is pinned.
 */
describe('Att bokföra: rows the previous system already booked', () => {
  it('shows the line Bankrader shows, through the same hook and so the same read and write', () => {
    expect(TO_BOOK).toContain("import { usePreviousSystemRowsNotice } from '@/components/transactions/PreviousSystemRowsNotice'")
    expect(TO_BOOK).toContain('usePreviousSystemRowsNotice({')
    // The hook is the one door: it reads and marks through the route that
    // selects only rows on or before the imported books' last day.
    expect(NOTICE).toContain("fetch('/api/transactions/previous-system')")
    expect(TO_BOOK).not.toContain('/api/transactions/previous-system')
  })

  it('asks again whenever the count of bank rows changes, reads the marked rows away, and shows where they went', () => {
    const call = TO_BOOK.slice(TO_BOOK.indexOf('usePreviousSystemRowsNotice({'), TO_BOOK.indexOf('})', TO_BOOK.indexOf('usePreviousSystemRowsNotice({')))
    expect(call).toContain('openRowCount: bankRowCount')
    expect(call).toContain('onMarked: () => void refreshBankRows()')
    expect(call).toContain('onShowIgnored: () => router.push(IGNORED_ROWS_HREF)')
    expect(TO_BOOK).toContain("rows.filter((r) => r.kind === 'bank').length")
  })

  it('waits for the list before it says anything, under the top bar', () => {
    const header = TO_BOOK.indexOf('<PageHeader')
    const line = TO_BOOK.indexOf('previousSystemNotice}', header)
    expect(line).toBeGreaterThan(header)
    expect(line).toBeLessThan(TO_BOOK.indexOf('<SegmentedControl'))
    expect(TO_BOOK.slice(header, line)).toContain('!loading && !failed')
  })
})
