import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

/**
 * Stryk rader: a rättelse the server refused (most often a line on a bank
 * account whose net would no longer match its linked bank row) said so only
 * in a toast that went away, and people pressed save again and again. The
 * server's sentence now stays in the dialog footer, beside the button, until
 * the lines change. The repo does not render components in tests, so the
 * wiring is pinned in the source.
 */
const SOURCE = fs.readFileSync(path.resolve(__dirname, '../StrikeLinesDialog.tsx'), 'utf8')
const submitStart = SOURCE.indexOf('async function handleSubmit()')
const catchBlock = SOURCE.slice(SOURCE.indexOf('} catch (err) {', submitStart), SOURCE.indexOf('} finally {', submitStart))

describe('StrikeLinesDialog refusal', () => {
  it('keeps the server\'s sentence instead of a toast', () => {
    expect(catchBlock).toContain(
      "message: getErrorMessage(anyErr.body ?? err, { context: 'journal_entry', statusCode: anyErr.status })",
    )
    expect(catchBlock).toContain('shownWith: null')
    expect(catchBlock).not.toContain('toast(')
  })

  it('pins it to the lines on screen when it arrives, so lines edited while the request ran do not hide it', () => {
    expect(SOURCE).toContain(
      'if (refusal && refusal.shownWith === null) setRefusal({ message: refusal.message, shownWith: { strikeIds, newLines } })',
    )
  })

  it('shows it until the lines change after it arrived', () => {
    expect(SOURCE).toContain(
      'refusal && (refusal.shownWith === null || (refusal.shownWith.strikeIds === strikeIds && refusal.shownWith.newLines === newLines))',
    )
  })

  it('says it in the footer, as an alert in the destructive tone, so a long verifikat never scrolls it away', () => {
    const footer = SOURCE.slice(SOURCE.indexOf('<DialogFooter>'), SOURCE.indexOf('</DialogFooter>'))
    // DialogFailure is the footer's alert in the destructive tone (components/ui/dialog.tsx).
    expect(footer).toContain('{refusalMessage ? (')
    expect(footer).toContain('<DialogFailure>')
    expect(footer).toContain('<span data-ph-mask="">{refusalMessage}</span>')
    expect(SOURCE.match(/\{refusalMessage \? \(/g)).toHaveLength(1)
  })

  it('clears it when the rättelse is sent again', () => {
    const submit = SOURCE.slice(submitStart, SOURCE.indexOf('try {', submitStart))
    expect(submit).toContain('setRefusal(null)')
  })
})
