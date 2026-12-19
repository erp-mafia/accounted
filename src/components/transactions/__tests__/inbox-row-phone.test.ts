import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { COLUMN_SHOWN_CLASS, NARROW_LINE_CLASS } from '../list-widths'

/**
 * A bank row under "Att bokföra" on a phone, and in a tablet's narrow list. The
 * Datum column hides there, so the row had no date at all, and the underlag
 * badge beside the title left only a few letters of the description. As on the
 * rows under Alla (#5424), the date and the marker are a line under the
 * description. The source shape is pinned; list-widths.test.ts renders the rows.
 */
const CARD = fs.readFileSync(path.resolve(__dirname, '../TransactionInboxCard.tsx'), 'utf8')
const DESCRIPTION_CELL = CARD.slice(
  CARD.indexOf("<td className={cn(TD_CLASS, 'max-w-0 w-full overflow-hidden')}>"),
  CARD.indexOf("{columns.has('category') && ("),
)

/** The line under the description, which takes over where the Datum column goes. */
function phoneLine(): string {
  const start = DESCRIPTION_CELL.indexOf('<span className={NARROW_LINE_CLASS}>')
  expect(start).toBeGreaterThan(-1)
  return DESCRIPTION_CELL.slice(start, DESCRIPTION_CELL.indexOf('</span>\n        </td>', start))
}

describe('Att bokföra on a phone', () => {
  it('still has no Datum column there', () => {
    expect(CARD).toContain("COLUMN_SHOWN_CLASS.date, '!pl-0 whitespace-nowrap date-figures text-muted-foreground'")
  })

  it('says the date and the underlag marker under the description', () => {
    const line = phoneLine()
    expect(line).toContain("{show('date') && <span className=\"date-figures\">{formatDate(transaction.date)}</span>}")
    // Icon only there: the visible label beside the date squeezed the line.
    expect(line).toContain('<TransactionAttachmentIndicator documentId={attachedDocumentId} labelClassName="hidden" />')
    // The row's exit animation collapses the line with the title.
    expect(NARROW_LINE_CLASS).toMatch(/^row-collapsible /)
  })

  it('keeps the marker beside the title only where the Datum column is', () => {
    expect(DESCRIPTION_CELL).toMatch(/<span className="hidden @xl:contents">\s*<TransactionAttachmentIndicator /)
    expect(COLUMN_SHOWN_CLASS.date).toContain('@xl:')
    expect(DESCRIPTION_CELL.match(/<TransactionAttachmentIndicator /g)).toHaveLength(2)
  })
})

const INDICATOR = fs.readFileSync(path.resolve(__dirname, '../TransactionAttachmentIndicator.tsx'), 'utf8')

describe('the underlag marker without its word', () => {
  it('drops the visible label of an attached underlag only, keeping its aria-label and title', () => {
    const attached = INDICATOR.slice(INDICATOR.indexOf('if (documentId) {'), INDICATOR.indexOf('if (earlierSystem) {'))
    expect(attached.match(/<span className=\{labelClassName\}>\{t\('attached_label'\)\}<\/span>/g)).toHaveLength(2)
    expect(attached.match(/t\('attached_label'\)/g)).toHaveLength(2)
    expect(attached.match(/aria-label=\{t\('attached_aria'\)\}/g)).toHaveLength(2)
    expect(attached.match(/title=\{t\('attached_title'\)\}/g)).toHaveLength(2)
  })
})
