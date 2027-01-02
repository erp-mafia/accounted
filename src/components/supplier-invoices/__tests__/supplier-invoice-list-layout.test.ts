/**
 * Leverantörsfakturor layout rules that a render test would not catch cheaply.
 *
 * The list holds six columns inside a laptop's content width (the column
 * budget above its table). Fakturadatum, OCR and Moms are extra columns a
 * person switches on, and they are drawn only from the width where they have
 * room: one breakpoint for the head, the cells and the chooser, so a chosen
 * column never shows in the head without its cells, nor the chooser where
 * nothing it offers would appear.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { SUPPLIER_INVOICE_OPTIONAL_COLUMN_IDS } from '@/lib/supplier-invoices/list-columns'

const page = readFileSync(join(process.cwd(), 'src/app/(dashboard)/supplier-invoices/page.tsx'), 'utf8')

function constant(name: string): string {
  const match = page.match(new RegExp(`const ${name} = '([^']+)'`))
  expect(match, name).not.toBeNull()
  return match![1]
}

describe('Leverantörsfakturor extra columns', () => {
  const columnClass = constant('EXTRA_COLUMN_CLASS')
  const chooserClass = constant('EXTRA_COLUMN_CHOOSER_CLASS')
  const replacedClass = constant('WHERE_EXTRA_COLUMNS_SHOW_HIDDEN_CLASS')

  it('share one breakpoint for the columns, the chooser and what a column replaces', () => {
    const breakpoint = columnClass.match(/^hidden (@min-\[\d+px\]):table-cell$/)?.[1]
    expect(breakpoint).toBeTruthy()
    expect(chooserClass).toBe(`hidden ${breakpoint}:inline-flex`)
    expect(replacedClass).toBe(`${breakpoint}:hidden`)
  })

  it('draw each extra column in the head and in the row, both from that breakpoint', () => {
    for (const id of SUPPLIER_INVOICE_OPTIONAL_COLUMN_IDS) {
      const blocks = page.split(`{extraColumns.has('${id}') && (`).slice(1)
      // One in the head, one in the row.
      expect(blocks, id).toHaveLength(2)
      for (const block of blocks) {
        // The cell's own opening tag: up to its first close.
        const cell = block.slice(0, block.search(/\/>|<\/th>|<\/td>|>\s*\{/))
        expect(cell, id).toContain('EXTRA_COLUMN_CLASS')
      }
    }
  })

  it('measure the list itself, not the window', () => {
    // The container is the table's own scroller: the docked assistant and a
    // hidden area menu change its width without changing the window's.
    const table = page.indexOf('<table className="w-full border-collapse text-[13px]">')
    const scroller = page.slice(page.lastIndexOf('<div', table), table)
    expect(scroller).toContain('@container')
  })

  it('put the chooser in the head of the table it changes, not in the toolbar', () => {
    const chooser = page.indexOf("aria-label={t('columns_button')}")
    const head = page.lastIndexOf('<thead>', chooser)
    expect(chooser).toBeGreaterThan(-1)
    expect(head).toBeGreaterThan(-1)
    expect(chooser).toBeLessThan(page.indexOf('</thead>', head))
    expect(page.slice(chooser - 400, chooser)).toContain('EXTRA_COLUMN_CHOOSER_CLASS')
  })
})

describe('Leverantörsfakturor selection for payment', () => {
  it('leaves out an invoice that waits for its attest, in the boxes and in "Välj alla"', () => {
    const rule = page.slice(page.indexOf('const isRowSelectable ='), page.indexOf('const selectableInvoices ='))
    expect(rule).toContain('!inv.waits_for_attest')
    expect(page).toContain('const selectableInvoices = filteredInvoices.filter(isRowSelectable)')
  })
})
