/**
 * A rule that repeats the reverse-charge box it was last booked in is
 * reviewed on every hit. Its page said it was ready to book on its own once
 * the autopilot is on, and the switch's toast that it can book with one
 * click, beside an Ett klick cell that says it is always reviewed.
 */
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'

const read = (file: string) => fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8')

describe('the texts of a rule that is always reviewed', () => {
  it('name the review as its next step, before any autopilot text', () => {
    const detail = read('RuleDetail.tsx')
    const next = detail.slice(detail.indexOf("k={t('next_label')}"))
    expect(next.indexOf("t('next_box')")).toBeGreaterThan(-1)
    for (const key of ['next_auto_on', 'next_auto', 'next_ready']) {
      expect(next.indexOf("t('next_box')")).toBeLessThan(next.indexOf(`t('${key}'`))
    }
    expect(detail).toContain("outcome: booksOnItsOwn ? t('read_outcome_auto') : t('read_outcome_propose')")
  })

  it('choose the toast by what the rule does, on the list and on the page', () => {
    for (const file of ['RuleDetail.tsx', 'RulesList.tsx']) {
      expect(read(file)).toContain('toast({ title: t(alwaysReviewToastKey(rule, alwaysReview)) })')
    }
  })

  it('promise neither one click nor the autopilot', () => {
    for (const key of ['next_box', 'toast_still_reviewed'] as const) {
      expect(sv.rules[key]).toMatch(/granskas/)
      expect(sv.rules[key]).not.toMatch(/klick|autopilot/i)
      expect(en.rules[key]).toMatch(/reviewed/)
      expect(en.rules[key]).not.toMatch(/click|autopilot/i)
    }
  })
})
