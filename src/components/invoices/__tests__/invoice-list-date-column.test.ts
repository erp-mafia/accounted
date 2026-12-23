/**
 * Kundfakturor layout rules that a render test would not catch cheaply.
 *
 * Fakturadatum is an extra column a person switches on, drawn only from the
 * list width where it has room: one breakpoint for the head, the cells and
 * the chooser, so the column never shows in the head without its cells, nor
 * the chooser where switching it on would show nothing.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const page = readFileSync(join(process.cwd(), 'src/app/(dashboard)/invoices/page.tsx'), 'utf8')

function constant(name: string): string {
  const match = page.match(new RegExp(`const ${name} = '([^']+)'`))
  expect(match, name).not.toBeNull()
  return match![1]
}

describe('Kundfakturor: the Fakturadatum column', () => {
  it('shares one breakpoint with its chooser', () => {
    const breakpoint = constant('INVOICE_DATE_COLUMN_CLASS').match(/^hidden (@min-\[\d+px\]):table-cell$/)?.[1]
    expect(breakpoint).toBeTruthy()
    expect(constant('INVOICE_DATE_CHOOSER_CLASS')).toBe(`hidden ${breakpoint}:inline-flex`)
  })

  it('is drawn in the head, the customer row and the invoice row, all from that breakpoint', () => {
    const blocks = page.split('{showInvoiceDate && ').slice(1)
    expect(blocks).toHaveLength(3)
    for (const block of blocks) {
      // The cell's own opening tag: up to its first close.
      expect(block.slice(0, block.search(/\/>|<\/td>|>\s*\{/))).toContain('INVOICE_DATE_COLUMN_CLASS')
    }
  })

  it('measures the list itself, not the window', () => {
    const table = page.indexOf('<table className="w-full border-collapse text-[13px]">')
    expect(page.slice(page.lastIndexOf('<div', table), table)).toContain('@container')
  })

  it('is not offered on the quotes list', () => {
    expect(page).toMatch(/const showInvoiceDate =\s+!isQuotesList && /)
    const chooser = page.indexOf('INVOICE_DATE_CHOOSER_CLASS,')
    expect(page.slice(page.lastIndexOf('<SortableTh', chooser), chooser)).toContain('{!isQuotesList && (')
  })
})
