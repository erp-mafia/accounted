/**
 * A year that opens on last year's closing balance, where the file's #IB has
 * other amounts that the import can book: the review asks what to do with the
 * difference. The verifikat is booked from the rows on screen, so every one of
 * them has to be on screen, and which answer is right depends on what happened
 * in the old program, so each answer says when it is.
 */
import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { createTranslator } from 'next-intl'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'
import { renderInLocale, visibleText } from '@/tests/i18n-render'
import { OpeningDifferenceQuestion, type OpeningDifferenceChoice } from '../OpeningDifferenceQuestion'

/** More rows than the preview's table shows before it counts the rest. */
const differences = Array.from({ length: 30 }, (_, i) => ({
  account: String(2310 + i), file: -(i + 1), books: 0, difference: i % 2 ? -(i + 1) : i + 1,
}))
const asked = (locale: 'sv' | 'en', choice: OpeningDifferenceChoice | null = null) =>
  renderInLocale(createElement(OpeningDifferenceQuestion, { differences, date: '2026-01-01', choice, onChoose: () => {} }), locale)

describe.each([['sv', sv], ['en', en]] as const)('the question about the opening balance\'s difference (%s)', (locale, messages) => {
  const t = createTranslator({ locale, messages, namespace: 'import' })

  it('has every differing account on screen', () => {
    const said = visibleText(asked(locale))
    for (const { account } of differences) expect(said).toContain(account)
    expect(said).not.toContain(t('ib_continuity_more', { count: 18 }))
  })

  it('says beside each answer when it is the right one, and suggests neither', () => {
    const html = asked(locale)
    const said = visibleText(html)
    // In view, not behind the "?": a closed popover draws nothing here.
    expect(said).toEqual(expect.arrayContaining([
      t('ib_difference_question'),
      t('ib_difference_keep'), t('ib_difference_keep_when'),
      t('ib_difference_book', { date: '2026-01-01' }), t('ib_difference_book_when'),
    ]))
    expect(said).not.toContain(t('ib_difference_help', { days: 50 }))
    expect(html).not.toContain('checked=""')
  })

  it('shows the answer given', () => {
    for (const [choice, label] of [['keep', t('ib_difference_keep')], ['book', t('ib_difference_book', { date: '2026-01-01' })]] as const) {
      const parts = asked(locale, choice).split(/checked=""[^>]*>/)
      expect(parts).toHaveLength(2)
      expect(visibleText(parts[1])[0]).toBe(label)
    }
  })
})
