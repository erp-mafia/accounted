import { describe, expect, it } from 'vitest'
import { createTranslator } from 'next-intl'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'
import { refusedPaymentTexts, restOfRefusedSigning } from '../BankIdSigningFlow'
import { shownRefusalCode } from '../payment-order-status'

const tFor = (locale: 'sv' | 'en') => createTranslator({ locale, messages: locale === 'sv' ? sv : en, namespace: 'bank_payments' }) as unknown as Parameters<typeof refusedPaymentTexts>[0]
const orders = [{ id: 'o1', payee_name: 'Erik Exempel' }, { id: 'o2', payee_name: 'Anna Exempelsson' }]

describe('the reason beside a closed payment (shownRefusalCode)', () => {
  it.each([
    ['cancelled' as const, 'FORMAT_ERROR', 'FORMAT_ERROR'],
    // How a BankID once ended is no reason on a payment a person cancelled since.
    ['cancelled' as const, 'SIGNING_SESSION_EXPIRED', null],
    ['cancelled' as const, 'PAYMENT_FAILED', null],
    ['cancelled' as const, null, null],
    ['rejected' as const, 'PSU_RIGHTS_MISSING', 'PSU_RIGHTS_MISSING'],
    ['failed' as const, 'A_NEW_CODE', 'A_NEW_CODE'],
    ['submitted' as const, 'PAYMENT_FAILED', null],
  ])('%s with %s shows %s', (status, provider_error_code, shown) => {
    expect(shownRefusalCode({ status, provider_error_code })).toBe(shown)
  })
})

describe('the payment the bank refused a signing for', () => {
  it.each([
    ['sv' as const, 'FORMAT_ERROR', 'Betalningen till Anna Exempelsson stoppade signeringen. Banken godtog inte uppgifterna i betalningen. Kontrollera mottagarens namn och kontouppgifter.'],
    ['en' as const, 'FORMAT_ERROR', "The payment to Anna Exempelsson stopped the signing. The bank did not accept the details of the payment. Check the payee's name and account details."],
    ['sv' as const, 'A_NEW_CODE', 'Betalningen till Anna Exempelsson stoppade signeringen. Banken godtog den inte. Kontrollera mottagarens namn och kontouppgifter. Bankens kod: A_NEW_CODE.'],
    ['sv' as const, 'CREDITOR_ACCOUNT_INVALID', 'Betalningen till Anna Exempelsson stoppade signeringen. Betalningen misslyckades: ogiltigt mottagarkonto. Kontrollera mottagarens kontouppgifter.'],
  ])('is named with its payee and the reason (%s, %s)', (locale, code, text) => {
    expect(refusedPaymentTexts(tFor(locale), { refused_payments: [{ id: 'o2', code }] }, orders)).toEqual([{ id: 'o2', text }])
  })

  describe('and the other payments of the signing', () => {
    const signed = ['o1', 'o2', 'o3', 'o4'].map((id) => ({ id }))
    const answer = (...left: Array<[string, string]>) => ({
      refused_payments: [{ id: 'o2', code: 'FORMAT_ERROR' }],
      orders: left.map(([id, status]) => ({ id, status, provider_status: null, outcome_unknown: false })),
    })

    it('are all unsigned when they left the signing', () => {
      expect(restOfRefusedSigning(answer(), signed)).toEqual({ listed: false, unsigned: [{ id: 'o1' }, { id: 'o3' }, { id: 'o4' }] })
      // The one refused may still be there, closed by the bank.
      expect(restOfRefusedSigning(answer(['o2', 'cancelled']), signed).listed).toBe(false)
    })

    it('are told apart when the bank took one, or has not confirmed the cancel of one: that one is listed, the rest named as unsigned', () => {
      for (const status of ['accepted', 'executed', 'awaiting_second_signer', 'submitted']) {
        expect(restOfRefusedSigning(answer(['o1', status]), signed)).toEqual({ listed: true, unsigned: [{ id: 'o3' }, { id: 'o4' }] })
      }
      expect(restOfRefusedSigning(answer(['o1', 'accepted'], ['o3', 'accepted'], ['o4', 'submitted']), signed)).toEqual({ listed: true, unsigned: [] })
    })

    it.each([
      ['sv', 1, 'Inte signerad: Hyresvärden AB 99 000 kr. Rätta betalningen som banken nekade, eller betala utan den.'],
      ['sv', 2, 'Inte signerade: Hyresvärden AB 99 000 kr. Rätta betalningen som banken nekade, eller betala utan den.'],
      ['en', 1, 'Not signed: Hyresvärden AB 99 000 kr. Correct the payment the bank refused, or pay without it.'],
    ] as const)('in words (%s, %i)', (locale, count, text) => {
      expect((tFor(locale) as unknown as (key: string, values: object) => string)('signing_refused_unsigned', { count, payments: 'Hyresvärden AB 99 000 kr' })).toBe(text)
    })
  })

  it('is left to the failure of the signing itself when the bank named none, or one this screen does not show', () => {
    expect(refusedPaymentTexts(tFor('sv'), { refused_payments: [] }, orders)).toBeNull()
    expect(refusedPaymentTexts(tFor('sv'), {}, orders)).toBeNull()
    expect(refusedPaymentTexts(tFor('sv'), null, orders)).toBeNull()
    expect(refusedPaymentTexts(tFor('sv'), { refused_payments: [{ id: 'o9', code: 'FORMAT_ERROR' }] }, orders)).toBeNull()
  })
})
