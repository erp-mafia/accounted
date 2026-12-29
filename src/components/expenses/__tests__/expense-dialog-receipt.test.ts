/**
 * The receipt in the utlägg dialog. The dialog covers the page it was opened
 * from, and date, amount and moms are read off the receipt, so the receipt
 * stands in the dialog, beside the form. Components are not rendered in this
 * suite (vitest runs in `node`), so the wiring is pinned on the source.
 */
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const dialog = fs.readFileSync(path.resolve(__dirname, '../../extensions/general/RegisterExpenseDialog.tsx'), 'utf8')

describe('the receipt in the utlägg dialog', () => {
  it('stands beside the form when there is one, in the width made for a page beside its controls', () => {
    expect(dialog).toContain("size={item.document_id ? 'document' : 'form'}")
    expect(dialog).toMatch(/\{item\.document_id && \(\s*<div className="[^"]*lg:sticky[^"]*">\s*<DocumentViewerPane documentId=\{item\.document_id\}/)
  })

  it("starts in the form's first field, not in the viewer's toolbar, except where a keyboard would cover the receipt", () => {
    expect(dialog).toContain('onOpenAutoFocus={focusFirstField}')
    expect(dialog).toMatch(/if \(!item\.document_id \|\| window\.matchMedia\('\(pointer: coarse\)'\)\.matches\) return/)
  })
})
