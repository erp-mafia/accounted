import { describe, it, expect } from 'vitest'
import { createTranslator } from 'next-intl'
import en from '@/messages/en.json'
import sv from '@/messages/sv.json'
import { answeredText, type AnsweredTexts } from '../answer-texts'

/** The thanks as the page builds its texts (page.tsx), from the real messages. */
function texts(locale: 'sv' | 'en'): AnsweredTexts {
  const t = createTranslator({ locale, messages: locale === 'sv' ? sv : en, namespace: 'invoice_action' })
  const company = 'Säljaren AB'
  return {
    thanksBody: t('thanks_body', { company }),
    thanksBodyWillPay: t('thanks_body_will_pay', { company }),
    answeredPaid: t('answered_paid'),
    answeredWillPay: t('answered_will_pay', { date: '{date}' }),
    answeredDisputed: t('answered_disputed'),
  }
}

describe('answeredText', () => {
  it.each(['sv', 'en'] as const)('names the chosen day, and never says the reminders have ended (%s)', (locale) => {
    const t = texts(locale)
    const said = answeredText(t, 'will_pay', '2027-01-08')
    expect(said).toContain('2027-01-08')
    expect(said).not.toContain('{date}')
    expect(said).not.toContain(t.thanksBody)
    expect(said).toContain(t.thanksBodyWillPay)
  })

  it('says the other answers as before', () => {
    const t = texts('sv')
    expect(answeredText(t, 'marked_paid', null)).toBe(`${t.answeredPaid} ${t.thanksBody}`)
    expect(answeredText(t, 'disputed', null)).toBe(`${t.answeredDisputed} ${t.thanksBody}`)
    expect(answeredText(t, null, null)).toBe(t.thanksBody)
  })
})
