import { describe, expect, it } from 'vitest'
import { createTranslator } from 'next-intl'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'
import { bankTookAnother, refusedPaymentTexts } from '../BankIdSigningFlow'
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

  const view = (...statuses: string[]) => ({
    refused_payments: [{ id: 'o2', code: 'FORMAT_ERROR' }],
    orders: statuses.map((status, i) => ({ id: `o${i * 2 + 1}`, status, provider_status: null, outcome_unknown: false })),
  })

  it('leaves the others unsigned, unless the bank took one of them all the same', () => {
    for (const taken of ['accepted', 'executed', 'awaiting_second_signer', 'awaiting_signature']) expect(bankTookAnother(view('cancelled', taken))).toBe(true)
    // Let go, closed at the bank, or kept there without a signature.
    for (const unsigned of [[], ['cancelled'], ['rejected'], ['submitted']]) expect(bankTookAnother(view(...unsigned))).toBe(false)
    expect(bankTookAnother({ orders: view('accepted').orders })).toBe(false)
    expect(bankTookAnother(null)).toBe(false)
  })

  it('is left to the failure of the signing itself when the bank named none, or one this screen does not show', () => {
    expect(refusedPaymentTexts(tFor('sv'), { refused_payments: [] }, orders)).toBeNull()
    expect(refusedPaymentTexts(tFor('sv'), {}, orders)).toBeNull()
    expect(refusedPaymentTexts(tFor('sv'), null, orders)).toBeNull()
    expect(refusedPaymentTexts(tFor('sv'), { refused_payments: [{ id: 'o9', code: 'FORMAT_ERROR' }] }, orders)).toBeNull()
  })
})
