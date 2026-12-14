import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

/**
 * Stryk rader: a rättelse the server refused (most often a line on a bank
 * account whose net would no longer match its linked bank row) said so only
 * in a toast that went away, and people pressed save again and again. The
 * server's sentence now stays in the dialog, under the lines, until the
 * lines change. The repo does not render components in tests, so the wiring
 * is pinned in the source.
 */
const SOURCE = fs.readFileSync(path.resolve(__dirname, '../StrikeLinesDialog.tsx'), 'utf8')
const submitStart = SOURCE.indexOf('async function handleSubmit()')
const catchBlock = SOURCE.slice(SOURCE.indexOf('} catch (err) {', submitStart), SOURCE.indexOf('} finally {', submitStart))

describe('StrikeLinesDialog refusal', () => {
  it('keeps the server\'s sentence with the lines it refused, instead of a toast', () => {
    expect(catchBlock).toContain(
      "message: getErrorMessage(anyErr.body ?? err, { context: 'journal_entry', statusCode: anyErr.status })",
    )
    expect(catchBlock).toContain('strikeIds,')
    expect(catchBlock).toContain('newLines,')
    expect(catchBlock).not.toContain('toast(')
  })

  it('shows it only while the lines are the ones refused', () => {
    expect(SOURCE).toContain(
      'refusal && refusal.strikeIds === strikeIds && refusal.newLines === newLines ? refusal.message : null',
    )
  })

  it('says it under the lines, above the footer', () => {
    const shown = SOURCE.indexOf('{refusalMessage && (')
    expect(shown).toBeGreaterThan(SOURCE.indexOf('Verifikationen måste ha minst två rader efter rättelsen'))
    expect(shown).toBeLessThan(SOURCE.indexOf('<DialogFooter>'))
    expect(SOURCE).toContain('<p role="alert" className="text-sm text-destructive">')
  })

  it('clears it when the rättelse is sent again', () => {
    const start = SOURCE.indexOf('async function handleSubmit()')
    const submit = SOURCE.slice(start, SOURCE.indexOf('try {', start))
    expect(submit).toContain('setRefusal(null)')
  })
})
