import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, rel), 'utf8')

const FORM = read('../JournalEntryForm.tsx')
const SV = JSON.parse(read('../../../messages/sv.json'))
const EN = JSON.parse(read('../../../messages/en.json'))

/** The condition between `start` and the `closer` that ends it, split into its `||` terms. */
function conditionTerms(start: string, closer: string): string[] {
  const from = FORM.indexOf(start)
  expect(from).toBeGreaterThan(-1)
  const body = FORM.slice(from + start.length, FORM.indexOf(closer, from + start.length))
  return body.split(' || ').map((term) => term.trim())
}

/**
 * "Granska & skapa" refuses a form that cannot be booked and shows why under
 * the buttons. A refusal whose reason had no line there looked like a dead
 * button: two complete lines whose sums differ showed nothing. The repo does
 * not render components in tests, so the source shape is pinned instead.
 */
describe('Granska & skapa answers every refusal', () => {
  const refusals = conditionTerms('const handleReview = () => {\n    if (', ') {')
  const hinted = conditionTerms('{showValidationHints && (', ') && (')

  it('opens the hint block for every reason the press is refused', () => {
    expect(refusals).toContain('!isBalanced')
    for (const reason of refusals) expect(hinted).toContain(reason)
  })

  it('names the difference when complete lines do not balance', () => {
    const start = FORM.indexOf('{!isBalanced && submittableLines.length >= 2 && incompleteLineCount === 0 && (')
    expect(start).toBeGreaterThan(FORM.indexOf('{showValidationHints && ('))
    const line = FORM.slice(start, FORM.indexOf('</p>', start))
    // The same figure, formatted the same way, as the Differens line above the buttons.
    expect(line).toContain("t('validation_unbalanced', { amount: formatCurrency(Math.abs(shownBalance.difference)) })")
    expect(FORM).toContain("t('difference', { amount: formatCurrency(Math.abs(shownBalance.difference)) })")
  })

  it('has the sentence in both languages', () => {
    expect(SV.journal_form.validation_unbalanced).toContain('{amount}')
    expect(EN.journal_form.validation_unbalanced).toContain('{amount}')
  })
})
