import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { alignedAmountColumnWidths } from '../use-aligned-amount-columns'

/*
 * The verifikat list's foldout shows the open verifikat's lines in a table of
 * their own. Its Debet ended about 66px left of the list's Belopp and Kredit
 * at the far right, so the lines' numbers did not stand under the row's.
 */
describe('alignedAmountColumnWidths', () => {
  // A list row: Belopp's cell spans 700..800 (its number ends at 792, the
  // cell pads 8px), the foldout's content 36..952.
  const amountCell = { left: 700, right: 800 }
  const foldout = { left: 36, right: 952 }

  it("ends Debet's numbers where Belopp's end, over Belopp's width", () => {
    const widths = alignedAmountColumnWidths(amountCell, foldout)
    expect(widths).not.toBeNull()
    // Kredit's cell runs from Debet's right edge to the foldout's.
    const debitRight = foldout.right - widths!.credit
    // A line's amount cell pads 16px on the right: its number ends at 792.
    expect(debitRight - 16).toBe(amountCell.right - 8)
    // Its left edge leaves the same 8px as Belopp's text box.
    expect(debitRight - widths!.debit).toBe(amountCell.left + 8)
    expect(widths!.debit).toBe(100)
  })

  it('gives Kredit the room after Belopp, up to the foldout edge', () => {
    expect(alignedAmountColumnWidths(amountCell, foldout)?.credit).toBe(952 - 808)
  })

  it('answers null when the foldout does not reach past Belopp', () => {
    expect(alignedAmountColumnWidths(amountCell, { left: 36, right: 805 })).toBeNull()
    expect(alignedAmountColumnWidths(amountCell, { left: 710, right: 952 })).toBeNull()
    expect(alignedAmountColumnWidths({ left: 800, right: 800 }, foldout)).toBeNull()
  })
})

describe('the verifikat list measures the open row', () => {
  const list = fs.readFileSync(path.resolve(__dirname, '../JournalEntryList.tsx'), 'utf8')

  it("hands the foldout's lines the widths measured from the open row's Belopp cell", () => {
    expect(list).toContain('ref={isExpanded ? amountCellRef : undefined}')
    expect(list).toContain('amountCellRef={expandedAmountCellRef}')
    expect(list).toContain('<div ref={expandedLinesRef}>')
    expect(list).toContain('amountColumnWidths={expandedLineWidths}')
  })
})
