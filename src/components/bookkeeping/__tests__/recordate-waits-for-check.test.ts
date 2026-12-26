import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

/**
 * Rätta datum: after a new date is typed, the period check answers after a
 * 250 ms pause and a request, and until then `preview` still holds the
 * previous date's answer. Enter (or a quick click) in that window moved the
 * verifikat without the check for the date on screen. Neither can submit
 * until that check has answered, and a failed check blocks as before. The
 * repo does not render components in tests, so the wiring is pinned in the
 * source.
 */
const SOURCE = fs.readFileSync(path.resolve(__dirname, '../RecordateEntryDialog.tsx'), 'utf8')

describe('RecordateEntryDialog waits for the check of the date on screen', () => {
  it('cannot submit while the check is running', () => {
    expect(SOURCE).toContain('const canSubmit = dateChanged && targetOpen && !previewLoading && !isSubmitting')
  })

  it('starts the check, and so the wait, on every new date', () => {
    const effect = SOURCE.slice(SOURCE.indexOf('// Resolve the target period status'), SOURCE.indexOf('const dateChanged'))
    expect(effect).toContain('setPreviewLoading(true)')
    expect(effect).toContain('if (!cancelled) setPreviewLoading(false)')
  })

  it('blocks on a failed check: no answer, so no open target period', () => {
    const effect = SOURCE.slice(SOURCE.indexOf('// Resolve the target period status'), SOURCE.indexOf('const dateChanged'))
    expect(effect).toMatch(/catch \{\s*if \(!cancelled\) \{\s*setPreview\(null\)/)
    expect(SOURCE).toContain("const targetOpen = preview?.status === 'open' && !!preview?.period_id")
  })

  it('the button and Enter share the condition', () => {
    expect(SOURCE).toContain('<Button onClick={() => handleSubmit()} disabled={!canSubmit} loading={isSubmitting}>')
    expect(SOURCE).toContain('onKeyDown={(e) => submitOnEnter(e, () => void handleSubmit(), canSubmit)}')
  })
})
