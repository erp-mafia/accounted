import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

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
