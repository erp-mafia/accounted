import { describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import type { WheelEvent } from 'react'
import { blurNumberFieldOnWheel } from '../number-wheel'

const read = (file: string) => readFileSync(path.join(process.cwd(), file), 'utf8')

function wheelOver(type: string) {
  const blur = vi.fn()
  blurNumberFieldOnWheel({ currentTarget: { type, blur } } as unknown as WheelEvent<HTMLInputElement>)
  return blur
}

// Scrolling the page with the pointer over a focused number input steps its
// value. The shared Input drops focus on the wheel; a bare number input has
// to be given the same guard.
describe('blurNumberFieldOnWheel', () => {
  it('drops focus from a number field, so the wheel scrolls the page', () => {
    expect(wheelOver('number')).toHaveBeenCalledTimes(1)
  })

  it('leaves every other field alone', () => {
    for (const type of ['text', 'date', 'email', 'search', '']) {
      expect(wheelOver(type)).not.toHaveBeenCalled()
    }
  })
})

describe('bare number inputs carry the wheel guard', () => {
  it('SettingsInput guards a number field and still calls the host\'s own onWheel', () => {
    const source = read('src/components/settings/SettingsRows.tsx')
    const settingsInput = source.slice(source.indexOf('export function SettingsInput'), source.indexOf('export function SettingsTextarea'))
    expect(settingsInput).toContain('blurNumberFieldOnWheel(event)')
    expect(settingsInput).toContain('onWheel?.(event)')
  })

  it('the invoice editor has no bare number input left: the row quantity and the row price are text fields the wheel cannot step', () => {
    const source = read('src/components/invoices/InvoiceEditor.tsx')
    // A bare <input ...> element (lower case: not the shared Input), up to the end of its opening tag.
    const bareNumberInputs = (source.match(/<input\b[\s\S]*?\/>/g) ?? []).filter((tag) => tag.includes('type="number"'))
    expect(bareNumberInputs).toEqual([])
    // The row quantity and price are RowNumberInput, a text field
    // (lib/invoices/editor/row-number.ts): no wheel step, so no guard to carry.
    const rowNumberInput = read('src/components/invoices/RowNumberInput.tsx')
    expect(rowNumberInput).toContain('type="text"')
    expect(rowNumberInput).not.toContain('type="number"')
    expect(source.match(/<RowNumberInput\b/g) ?? []).toHaveLength(2)
  })

  it('the article form relies on SettingsInput for it and keeps no copy of its own', () => {
    expect(read('src/components/articles/ArticleForm.tsx')).not.toContain('blurOnWheel')
  })
})
