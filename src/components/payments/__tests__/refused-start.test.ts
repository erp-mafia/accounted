import { describe, expect, it } from 'vitest'
import en from '@/messages/en.json'
import sv from '@/messages/sv.json'
import { refusedStartText } from '../BankIdSigningFlow'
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

  it('leaves every other refusal its own words: the reason the bank gave, else the sentence of its code', () => {
    expect(refusedStartText(t, refused('PAYMENT_PROVIDER_REFUSED'), 'sv')).toBe('sentence of provider_FORMAT_ERROR')
    const none = Object.assign((key: string) => key, { has: () => false })
    expect(refusedStartText(none, refused('PAYMENT_PROVIDER_REFUSED'), 'sv')).toBe('Banken tog inte emot betalningen. Kontrollera uppgifterna och försök igen.')
  })
})
