/**
 * A refused approval in the assistant's card (RefusedInChat): a question the
 * card has no answer to (the invoice was booked from another copy meanwhile)
 * leads to the proposal in Att godkänna, where "Bokför ändå" is. Any other
 * refusal is only its text.
 */
import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderInLocale, visibleText } from '@/tests/i18n-render'
import { proposalReviewHref } from '@/lib/worklist/decision-inbox-address'
import { RefusedInChat } from '../refused-in-chat'

const MESSAGE = 'Fakturanummer 1042 är redan bokfört på verifikat A1.'
const shown = (code: string | null, locale: 'sv' | 'en' = 'sv') =>
  renderInLocale(createElement(RefusedInChat, { message: MESSAGE, code, operationId: 'op-1' }), locale)

describe('a refused approval in the chat', () => {
  it('leads a question to the review that can answer it, in both languages', () => {
    for (const [locale, label] of [['sv', 'Öppna i Att godkänna'], ['en', 'Open in To approve']] as const) {
      const html = shown('VOUCHER_NEEDS_CONFIRMATION', locale)
      expect(html).toContain(`href="${proposalReviewHref('op-1')}"`)
      expect(visibleText(html).join(' ')).toContain(label)
      expect(visibleText(html).join(' ')).toContain(MESSAGE)
    }
  })

  it('says any other refusal as it is, with no link', () => {
    for (const code of ['PERIOD_LOCKED', null]) {
      expect(visibleText(shown(code)).join(' ')).toBe(MESSAGE)
      expect(shown(code)).not.toContain('href')
    }
  })
})
