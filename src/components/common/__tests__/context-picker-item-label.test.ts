/**
 * A picker row's balance lines are text in the row, not a hover title: a phone has no hover, so a
 * figure only in a title never shows there. They wrap rather than truncate: on a phone the
 * amount at the end of a truncated line was cut off.
 */
import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ContextPickerItemLabel } from '../ContextPicker'

describe('ContextPickerItemLabel', () => {
  it('renders each line as visible, wrapping text under the label, with no title attribute', () => {
    const lines = ['Bokfört saldo: 20 kr', 'Skatteverkets saldo: −500 kr', 'Synkat saldo: 0 kr']
    const html = renderToStaticMarkup(createElement(ContextPickerItemLabel, { item: { label: 'Skattekonto 1630', lines } }))
    expect(html).toContain('>Skattekonto 1630<')
    for (const line of lines) expect(html).toContain(`<span class="block text-[12px] font-normal text-muted-foreground">${line}</span>`)
    expect(html).not.toContain('title=')
  })

  it('renders the label alone when there are no lines', () => {
    const html = renderToStaticMarkup(createElement(ContextPickerItemLabel, { item: { label: 'Alla källor' } }))
    expect(html).toBe('<span class="min-w-0 flex-1 truncate">Alla källor</span>')
    expect(renderToStaticMarkup(createElement(ContextPickerItemLabel, { item: { label: 'Alla källor', lines: [] } }))).toBe(html)
  })
})
