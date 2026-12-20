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
    expect(NOTICE).toContain('fetch(`/api/transactions/previous-system${query}`)')
    expect(TO_BOOK).not.toContain('/api/transactions/previous-system')
  })

  it('asks again whenever the count of bank rows changes, reads the marked rows away, and shows where they went', () => {
    const call = TO_BOOK.slice(TO_BOOK.indexOf('usePreviousSystemRowsNotice({'), TO_BOOK.indexOf('})', TO_BOOK.indexOf('usePreviousSystemRowsNotice({')))
    expect(call).toContain('openRowCount: readyLine || readyPending ? 0 : bankRowCount')
    expect(call).toContain('onMarked: () => void refreshBankRows()')
    expect(call).toContain('onShowIgnored: () => router.push(IGNORED_ROWS_HREF)')
    expect(TO_BOOK).toContain("rows.filter((r) => r.kind === 'bank').length")
  })

  it('waits for the list before it says anything, under the top bar', () => {
    const header = TO_BOOK.indexOf('<PageHeader')
    const gate = TO_BOOK.indexOf('{!loading && !failed && !readyPending && (', header)
    expect(gate).toBeGreaterThan(header)
    expect(TO_BOOK.slice(gate, TO_BOOK.indexOf('<SegmentedControl'))).toContain('previousSystemNotice')
  })
})

describe('Att bokföra: rows with a ready-made match', () => {
  const gate = TO_BOOK.indexOf('{!loading && !failed && !readyPending && (')
  const line = TO_BOOK.slice(gate, TO_BOOK.indexOf('<SegmentedControl'))

  it('is the one attention line while there are any, before the previous-system line, and never for a viewer', () => {
    expect(TO_BOOK).toContain('const readyLine = canWrite && readyMatches.length > 0')
    expect(line).toContain('readyLine ? (')
    expect(line.indexOf("t('ready_line'")).toBeLessThan(line.indexOf('previousSystemNotice'))
  })

  it('says nothing while the checks behind the line are read, and asks nothing of the previous-system read meanwhile', () => {
    expect(TO_BOOK).toContain('{!loading && !failed && !readyPending && (readyLine ? (')
    expect(TO_BOOK).toContain('openRowCount: readyLine || readyPending ? 0 : bankRowCount')
  })

  it('opens the review on the matches as they were when the line was pressed, and reads the rows again after a run', () => {
    expect(line).toContain('onClick: () => setReviewing(readyMatches)')
    const dialog = TO_BOOK.slice(TO_BOOK.indexOf('<ReadyMatchesDialog'), TO_BOOK.indexOf('/>', TO_BOOK.indexOf('<ReadyMatchesDialog')))
    expect(dialog).toContain('matches={reviewing}')
    expect(dialog).toContain('onMatched={() => void refreshBankRows()}')
  })

  it('confirms through the single-row doors only, and says up front what the press does', () => {
    const review = read('../ReadyMatchesDialog.tsx')
    expect(review).toContain('confirmReadyMatches(')
    expect(review).not.toMatch(/fetch\(['`]\/api\//)
    expect(review).toContain('<DialogConsequence>')
    expect(review).toContain('<Checkbox')
  })
})

describe('Att bokföra: the rows on screen', () => {
  it('are the rows of the view the booking screen walks, and every way into a row carries that view back', () => {
    expect(TO_BOOK).toContain('const shown = toBookShownRows(rows, { filter, search, sort })')
    expect(TO_BOOK).toContain('const listHref = toBookListHref(filter, { search, sort })')
    expect(TO_BOOK).toContain('bookingScreenHref(toBookScreenSubject(row), listHref)')
    expect(TO_BOOK).toContain('inboxFocusHref(inboxBase, row.inboxItemId as string, listHref)')
  })

  it('are drawn a step at a time, from the first again when the filter, the search or the sort changes', () => {
    expect(TO_BOOK).toContain('shown.slice(0, visibleCount).map((row) => (')
    expect(TO_BOOK).toContain('<ShowMoreFooter shown={visibleCount} total={shown.length}')
    expect(TO_BOOK.match(/fromTheTop\(\)/g)).toHaveLength(2)
    expect(TO_BOOK).toMatch(/TX_SORT_DEFAULT_COLUMN,\s+fromTheTop,/)
  })
})
