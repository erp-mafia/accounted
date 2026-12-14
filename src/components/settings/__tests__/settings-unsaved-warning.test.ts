import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { clickMakesSettingsDirty, inputMakesSettingsDirty } from '../settings-dirty'

/**
 * A settings form with changes nobody saved asks before the tab is closed or
 * reloaded (the browser's "leave site?"), and stops asking once a save went
 * through. Every settings section that saves to /api/settings does it through
 * SettingsFormWrapper, so the wrapper is the one place that holds it.
 */
const source = readFileSync(path.resolve(__dirname, '../SettingsFormWrapper.tsx'), 'utf8')

describe('SettingsFormWrapper unsaved warning', () => {
  it('registers the wrapper dirty state with useUnsavedChanges', () => {
    expect(source).toContain("import { useUnsavedChanges } from '@/lib/hooks/use-unsaved-changes'")
    expect(source).toMatch(/useUnsavedChanges\(dirty\)/)
  })

  it('clears the dirty state only after a save that went through', () => {
    const afterSave = source.slice(source.indexOf('if (result) {'))
    const block = afterSave.slice(0, afterSave.indexOf('}\n'))
    expect(block).toContain('setDirty(false)')
    expect(source.match(/setDirty\(false\)/g)?.length).toBe(1)
  })
})

/**
 * A stand-in element for closest(): attributes per level, the event target
 * first and its parents after. Reads the two selector forms the decision
 * uses: [name], [name="value"] and :not([name]).
 */
function element(...levels: Record<string, string>[]): EventTarget {
  const matches = (attrs: Record<string, string>, selector: string) => {
    for (const [, name, value] of selector.replace(/:not\(\[[\w-]+\]\)/g, '').matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)) {
      if (!(name in attrs) || (value !== undefined && attrs[name] !== value)) return false
    }
    for (const [, name] of selector.matchAll(/:not\(\[([\w-]+)\]\)/g)) {
      if (name in attrs) return false
    }
    return true
  }
  return {
    closest: (selector: string) => levels.find((attrs) => matches(attrs, selector)) ?? null,
  } as unknown as EventTarget
}

describe('what makes a settings form dirty', () => {
  it('a typed or picked value does', () => {
    expect(inputMakesSettingsDirty(element({ name: 'invoice_prefix' }, { class: 'row' }))).toBe(true)
    expect(inputMakesSettingsDirty(null)).toBe(true)
  })

  it('a press on a switch saved with the form does', () => {
    // The thumb inside the switch button is what the pointer lands on.
    expect(clickMakesSettingsDirty(element({ class: 'thumb' }, { role: 'switch' }))).toBe(true)
    expect(clickMakesSettingsDirty(element({ role: 'switch' }))).toBe(true)
  })

  it('a switch that saves itself does not, nor a disabled switch, nor any other click', () => {
    expect(clickMakesSettingsDirty(element({ class: 'thumb' }, { role: 'switch', 'data-saves-itself': '' }))).toBe(false)
    expect(clickMakesSettingsDirty(element({ role: 'switch' }, { 'data-saves-itself': '' }))).toBe(false)
    expect(clickMakesSettingsDirty(element({ role: 'switch', disabled: '' }))).toBe(false)
    expect(clickMakesSettingsDirty(element({ type: 'button' }))).toBe(false)
    expect(clickMakesSettingsDirty(null)).toBe(false)
  })

  it('an input from a control that saves itself does not', () => {
    expect(inputMakesSettingsDirty(element({ name: 'x' }, { 'data-saves-itself': '' }))).toBe(false)
  })

  it('the wrapper asks these for its input and its switch clicks', () => {
    expect(source).toContain('if (inputMakesSettingsDirty(e.target)) setDirty(true)')
    expect(source).toContain('if (clickMakesSettingsDirty(e.target)) setDirty(true)')
  })
})

describe('controls inside a settings form that save themselves', () => {
  const read = (file: string) => readFileSync(path.resolve(__dirname, '..', file), 'utf8')

  it.each([
    // Fakturering: the invoice kinds and Kundorder sit inside the form and save on toggle.
    ['InvoiceTypesSettings.tsx', 'useSaveSettings()'],
    ['NavGateToggle.tsx', 'useSaveSettings()'],
  ])('%s marks its switch', (file, save) => {
    const src = read(file)
    expect(src).toContain(save)
    expect(src).toMatch(/<Switch\s+id=\{[\w]+\}\s+data-saves-itself=""/)
  })
})
