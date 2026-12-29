import { createTranslator } from 'next-intl'
import { describe, expect, it } from 'vitest'
import en from '@/messages/en.json'
import sv from '@/messages/sv.json'
import { refusedForGood, refusedStartText, waitsToBeSignedAgain } from '../BankIdSigningFlow'
import { PaymentsClientError, signingOfRefusedStart, type SigningView } from '../payments-client'

const held: SigningView = {
  batch_id: 'batch-1',
  status: 'failed',
  challenge: null,
  failure_code: 'CONNECTOR_PAYMENTS_OUTCOME_UNKNOWN',
  step: null,
  follow_up: false,
  orders: [{ id: 'o1', status: 'submitted', provider_status: null, outcome_unknown: true, bank_confirming: false }],
}

const refusal = (code: string, details?: Record<string, unknown>) => new PaymentsClientError({ error: { code, message: 'x', details } }, 502)

describe('a refused start that moved its payments (crm#1357)', () => {
  it('reads the signing the start left its payments in, so the screen stops offering the same start', () => {
    expect(signingOfRefusedStart(refusal('PAYMENT_ORDERS_OUTCOME_UNKNOWN', { payment_order_id: 'o1', signing: held }))).toEqual(held)
  })

  it('reads nothing from a refusal that left the payments approved, or from a server before the field', () => {
    expect(signingOfRefusedStart(refusal('PAYMENT_PROVIDER_UNAVAILABLE', { provider_code: 'RATE_LIMITED' }))).toBeNull()
    expect(signingOfRefusedStart(refusal('PAYMENT_ORDERS_WRONG_STATUS'))).toBeNull()
    expect(signingOfRefusedStart(new PaymentsClientError(null, 504))).toBeNull()
    expect(signingOfRefusedStart(new TypeError('Failed to fetch'))).toBeNull()
  })

  it('reads nothing from a signing that is not one', () => {
    expect(signingOfRefusedStart(refusal('PAYMENT_ORDERS_OUTCOME_UNKNOWN', { signing: { batch_id: 'batch-1' } }))).toBeNull()
    expect(signingOfRefusedStart(refusal('PAYMENT_ORDERS_OUTCOME_UNKNOWN', { signing: 'batch-1' }))).toBeNull()
  })
})

describe("a start the bank refused for good, as for the day's limit", () => {
  const limit = refusal('PAYMENT_PROVIDER_REFUSED', { provider_code: 'DAILY_PAYMENT_LIMIT_EXCEEDED', http_status: 429 })

  it.each([
    { locale: 'sv', messages: sv, says: 'Ändra gränsen i internetbanken' },
    { locale: 'en', messages: en, says: 'Change the limit in the online bank' },
  ] as const)('says what to do at the bank, not to try again in a while ($locale)', ({ locale, messages, says }) => {
    const t = createTranslator({ locale, messages: { bank_payments: messages.bank_payments }, namespace: 'bank_payments' }) as unknown as Parameters<typeof refusedStartText>[0]
    expect(refusedStartText(t, limit, locale)).toContain(says)
  })

  it('is told apart from one the same signing can be started again after', () => {
    expect(refusedForGood(limit)).toBe(true)
    expect(refusedForGood(refusal('PAYMENT_PROVIDER_REFUSED', { provider_code: 'PSU_RIGHTS_MISSING' }))).toBe(true)
    expect(refusedForGood(refusal('PAYMENT_PROVIDER_REFUSED', { provider_code: 'FUNDS_NOT_AVAILABLE' }))).toBe(false)
    expect(refusedForGood(refusal('PAYMENT_PROVIDER_UNAVAILABLE', { provider_code: 'RATE_LIMITED' }))).toBe(false)
    expect(refusedForGood(new PaymentsClientError(null, 504))).toBe(false)
    expect(refusedForGood(new TypeError('Failed to fetch'))).toBe(false)
  })

  it.each([
    { locale: 'sv', messages: sv },
    { locale: 'en', messages: en },
  ] as const)('leaves the payment to be signed again, and says where it is by the names on screen, so that nobody makes it twice ($locale)', ({ locale, messages }) => {
    const t = createTranslator({ locale, messages: { bank_payments: messages.bank_payments }, namespace: 'bank_payments' })
    for (const count of [1, 2]) {
      const text = t('signing_waits', { count })
      expect(text).toContain(messages.payments_page.title)
      expect(text).toContain(messages.payments_page.section_to_sign)
    }
    // The signer on a payment signing link has no such page.
    expect(t('signing_waits_link', { count: 1 })).not.toContain(messages.payments_page.title)
  })

  it('says so only when no payment is left in the signing and the bank can be made to accept it', () => {
    // Its start refused: nothing is left. Its BankID refused: the poll answers the signing without them.
    expect(waitsToBeSignedAgain(null, 'DAILY_PAYMENT_LIMIT_EXCEEDED')).toBe(true)
    expect(waitsToBeSignedAgain({ orders: [] }, 'PSU_RIGHTS_MISSING')).toBe(true)
    // The bank did not confirm the cancel: the payment is kept in the signing.
    expect(waitsToBeSignedAgain(held, 'DAILY_PAYMENT_LIMIT_EXCEEDED')).toBe(false)
    for (const code of ['SIGNING_SESSION_EXPIRED', 'SCA_REDIRECT_UNSUPPORTED', null]) expect(waitsToBeSignedAgain({ orders: [] }, code)).toBe(false)
  })
})

describe('a payment the bank takes no second BankID on', () => {
  // What the restart answers for it, as the dialog shows it in place of Signera igen.
  const refused = (code: string) => new PaymentsClientError({ error: { code, message: 'x', details: { provider_code: 'FORMAT_ERROR' } } }, 409)
  /** The bank's refusal codes as the screen has them, one for the code of this refusal among them. */
  const t = Object.assign((key: string) => `sentence of ${key}`, { has: (key: string) => key === 'provider_FORMAT_ERROR' })

  it.each([
    { locale: 'sv', says: 'kan inte signeras igen', screen: sv.payments_page },
    { locale: 'en', says: 'cannot be signed again', screen: en.payments_page },
  ] as const)('says it cannot be signed again, and which button to press on which page instead ($locale)', ({ locale, says, screen }) => {
    const text = refusedStartText(t, refused('PAYMENT_SIGNING_NOT_REPEATABLE'), locale)
    expect(text).toContain(says)
    // The button and the page by the names they have on screen.
    expect(text).toContain(screen.cancel_one)
    expect(text).toContain(screen.title)
  })

  it('sends the signer on a payment signing link to its sender: they have no login to cancel it with', () => {
    const texts = (['sv', 'en'] as const).map((locale) => refusedStartText(t, refused('PAYMENT_SIGNING_LINK_NOT_REPEATABLE'), locale))
    expect(texts[0]).toContain('Be den som skickade länken')
    expect(texts[1]).toContain('Ask the sender of the link')
    for (const text of texts) expect(text).not.toMatch(/Betalningar|Payments/)
  })

  it('says to pay by file where the bank signs on its own page only', () => {
    expect(refusedStartText(t, refused('PAYMENT_SIGNING_REDIRECT_UNSUPPORTED'), 'sv')).toContain('betalfil')
    expect(refusedStartText(t, refused('PAYMENT_SIGNING_REDIRECT_UNSUPPORTED'), 'en')).toContain('payment file')
  })

  it.each([
    { locale: 'sv', messages: sv },
    { locale: 'en', messages: en },
  ] as const)('says where to answer about one the bank does not find, by the names on screen, not that the bank refused it ($locale)', ({ locale, messages }) => {
    for (const code of ['PAYMENT_NOT_FOUND_AT_BANK', 'SAME_PAYMENT_NOT_FOUND_AT_BANK']) {
      const text = refusedStartText(t, refused(code), locale)
      expect(text).toContain(messages.payments_page.title)
      expect(text).toContain(messages.payments_page.resolve)
      expect(text).toContain(messages.bank_payments.status_not_found_at_bank)
    }
    const link = refusedStartText(t, refused('PAYMENT_SIGNING_LINK_NOT_FOUND_AT_BANK'), locale)
    expect(link).toContain(locale === 'sv' ? 'Be den som skickade länken' : 'Ask the sender of the link')
    expect(link).not.toContain(messages.payments_page.resolve)
  })

  it('leaves every other refusal its own words: the reason the bank gave, else the sentence of its code', () => {
    expect(refusedStartText(t, refused('PAYMENT_PROVIDER_REFUSED'), 'sv')).toBe('sentence of provider_FORMAT_ERROR')
    const none = Object.assign((key: string) => key, { has: () => false })
    expect(refusedStartText(none, refused('PAYMENT_PROVIDER_REFUSED'), 'sv')).toBe('Banken tog inte emot betalningen. Kontrollera uppgifterna och försök igen.')
  })
})
