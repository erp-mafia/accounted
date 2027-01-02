import { createElement, type ComponentProps } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { SettingsReveal } from '../SettingsRows'

/**
 * A closed SettingsReveal hides its rows by clipping them. Radix puts a
 * hidden native field, positioned absolutely, beside every select and switch,
 * and overflow clips such a field only when the clipping box is positioned
 * itself. Without that the fields of a closed section keep the page as tall as
 * the open one: Inställningar > Löner scrolled through 1 300 empty pixels.
 */
describe('SettingsReveal', () => {
  it.each([true, false])('clips from a positioned box (open: %s)', (open) => {
    const html = renderToStaticMarkup(createElement(SettingsReveal, { open } as ComponentProps<typeof SettingsReveal>, 'rows'))
    const clip = [...html.matchAll(/class="([^"]*)"/g)].map((m) => m[1].split(' ')).find((names) => names.includes('overflow-hidden'))
    expect(clip).toContain('relative')
  })
})
