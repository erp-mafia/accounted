import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

/**
 * A bank row under "Att bokföra" on a phone. The Datum column hides there, so
 * the row had no date at all, and the underlag badge beside the title left
 * only a few letters of the description. As on the rows under Alla (#5424),
 * the date and the marker are a line under the description. The repo does not
 * render components in tests, so the source shape is pinned.
 */
const CARD = fs.readFileSync(path.resolve(__dirname, '../TransactionInboxCard.tsx'), 'utf8')
const DESCRIPTION_CELL = CARD.slice(
  CARD.indexOf("<td className={cn(TD_CLASS, 'max-w-0 w-full overflow-hidden')}>"),
  CARD.indexOf("{columns.has('category') && ("),
)

/** The line under the description, shown below sm only. */
function phoneLine(): string {
  const start = DESCRIPTION_CELL.indexOf('sm:hidden">')
  expect(start).toBeGreaterThan(-1)
  return DESCRIPTION_CELL.slice(start, DESCRIPTION_CELL.indexOf('</span>\n        </td>', start))
}

describe('Att bokföra on a phone', () => {
  it('still has no Datum column there', () => {
    expect(CARD).toContain("'hidden !pl-0 whitespace-nowrap date-figures text-muted-foreground sm:table-cell'")
  })

  it('says the date and the underlag marker under the description', () => {
    const line = phoneLine()
    expect(line).toContain("{show('date') && <span className=\"date-figures\">{formatDate(transaction.date)}</span>}")
    expect(line).toContain('<TransactionAttachmentIndicator documentId={attachedDocumentId} />')
    // The row's exit animation collapses the line with the title.
    expect(DESCRIPTION_CELL).toMatch(/<span className="row-collapsible [^"]*sm:hidden">/)
  })

  it('keeps the marker beside the title from sm up only', () => {
    expect(DESCRIPTION_CELL).toMatch(
      /<span className="hidden sm:contents">\s*<TransactionAttachmentIndicator documentId=\{attachedDocumentId\} \/>\s*<\/span>/,
    )
    expect(DESCRIPTION_CELL.match(/<TransactionAttachmentIndicator /g)).toHaveLength(2)
  })
})
