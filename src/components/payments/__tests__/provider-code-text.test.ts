import fs from 'node:fs'
import path from 'node:path'
import { createTranslator } from 'next-intl'
import { describe, expect, it } from 'vitest'
import type { BankPaymentsTranslator } from '@/lib/payments/orders/failed-payment-reason'
import { PERMANENT_SIGNING_FAILURES } from '../payment-order-status'
import { providerCodeText, signingFailureText, skipReasonText } from '../payments-client'

/**
 * The bank's refusal codes as sentences: every code the signing screen may
 * show for good (PERMANENT_SIGNING_FAILURES) and every documented payment
 * refusal has a text under bank_payments.provider_<code> in both locales, the
 * Swedish one from the provider's own table. A code without a text falls back
 * to the generic sentence, so a missing key is silent in the UI; this is where
 * it is loud.
 */

const ROOT = path.resolve(__dirname, '../../..')
const messages = (locale: 'sv' | 'en') =>
  (JSON.parse(fs.readFileSync(path.join(ROOT, 'messages', `${locale}.json`), 'utf8')) as { bank_payments: Record<string, string> }).bank_payments

/** Payment refusals from the provider's error table. */
const DOCUMENTED_REFUSALS = [
  'FUNDS_NOT_AVAILABLE',
  'CREDITOR_ACCOUNT_INVALID',
  'DEBTOR_ACCOUNT_INVALID',
  'FORMAT_ERROR',
  'DAILY_PAYMENT_LIMIT_EXCEEDED',
  'PSU_ACCOUNT_LIMIT_EXCEEDED',
  'OCR_REF_REQUIRED',
  'PAYMENT_DUPLICATES_EXISTS',
  'PAYMENT_PRODUCT_AGREEMENT_MISSING',
  'PAYMENT_PSU_CANCELLED',
  'PAYMENT_EXECUTION_ERROR',
  'TPP_KYC_INVALID',
  'SIGNING_SESSION_EXPIRED',
  'SIGNING_SESSION_ONGOING',
  'SIGNING_SESSION_PSU_CANCELLED',
  'BASKET_PAYMENT_PRODUCT_NOT_SUPPORTED',
  'BASKET_PAYMENTS_PARTIALLY_REJECTED',
  'EXECUTION_DATE_INVALID',
  'EXECUTION_DATE_INVALID_PAST',
  'CONNECTOR_BANK_THROTTLED',
]

function tFor(locale: 'sv' | 'en') {
  const bank = messages(locale)
  const t = ((key: string) => bank[key] ?? `bank_payments.${key}`) as { (key: string): string; has: (key: string) => boolean }
  t.has = (key: string) => key in bank
  return t
}

describe('providerCodeText', () => {
  it.each(['sv', 'en'] as const)('has a sentence for every permanent failure and documented refusal (%s)', (locale) => {
    const t = tFor(locale)
    const missing = [...PERMANENT_SIGNING_FAILURES, ...DOCUMENTED_REFUSALS].filter((code) => providerCodeText(t, code) === null)
    expect(missing).toEqual([])
  })

  it.each(['sv', 'en'] as const)('asks for the Nordea Corporate Netbank logon id when the bank refused a signing for it (%s)', (locale) => {
    const text = providerCodeText(tFor(locale), 'PSU_AUTHORISER_ID_MISSING')
    expect(text).toContain('Nordea Corporate Netbank')
    expect(PERMANENT_SIGNING_FAILURES.has('PSU_AUTHORISER_ID_MISSING')).toBe(false)
  })

  // SCA_FAILED is our own code for a signing the bank ended without giving a reason, also when it
  // never opened BankID: the generic sentence blamed the person for cancelling or being too slow.
  it.each(['sv', 'en'] as const)('says that the bank gave no reason, and what to check, when it ended a signing without one (%s)', (locale) => {
    const text = providerCodeText(tFor(locale), 'SCA_FAILED')
    expect(text).toContain(locale === 'sv' ? 'utan att ange någon orsak' : 'without giving a reason')
    expect(text).toContain(locale === 'sv' ? 'mottagarens uppgifter' : "the payee's details")
    expect(text).toContain(locale === 'sv' ? 'rätt att signera betalningar' : 'the right to sign payments')
    expect(text).not.toBe(messages(locale).signing_failed)
    expect(PERMANENT_SIGNING_FAILURES.has('SCA_FAILED')).toBe(false)
  })

  it('answers null for an unknown or missing code, so the caller falls back to its generic sentence', () => {
    const t = tFor('sv')
    expect(providerCodeText(t, 'SOMETHING_NEW')).toBeNull()
    expect(providerCodeText(t, null)).toBeNull()
    expect(providerCodeText(t, undefined)).toBeNull()
  })

  it("names insufficient funds by the provider's code, not a code of our own", () => {
    for (const locale of ['sv', 'en'] as const) {
      const bank = messages(locale)
      expect(bank.provider_FUNDS_NOT_AVAILABLE).toBeTruthy()
      expect(bank).not.toHaveProperty('provider_INSUFFICIENT_FUNDS')
    }
  })

  it('keeps the Swedish and English provider texts in step', () => {
    const sv = Object.keys(messages('sv')).filter((k) => k.startsWith('provider_')).sort()
    const en = Object.keys(messages('en')).filter((k) => k.startsWith('provider_')).sort()
    expect(sv).toEqual(en)
  })
})

describe('signingFailureText: why a BankID ended unsigned, on a row', () => {
  const tOf = (locale: 'sv' | 'en') =>
    createTranslator({ locale, messages: { bank_payments: messages(locale) }, namespace: 'bank_payments' }) as unknown as Parameters<typeof signingFailureText>[0]

  it('says it in a few words when the code has them', () => {
    expect(signingFailureText(tOf('sv'), 'SCA_FAILED')).toBe('banken angav ingen orsak')
    expect(signingFailureText(tOf('en'), 'SCA_FAILED')).toBe('the bank gave no reason')
  })

  it.each(['sv', 'en'] as const)('else as the sign dialog says it, so what the person has to fix is on the row (%s)', (locale) => {
    expect(signingFailureText(tOf(locale), 'PSU_RIGHTS_MISSING')).toBe(messages(locale).provider_PSU_RIGHTS_MISSING)
  })

  it('else gives the code, without calling it the bank\'s: it can be Accounted\'s own', () => {
    expect(signingFailureText(tOf('sv'), 'UNEXPECTED_ERROR')).toBe('kod UNEXPECTED_ERROR')
    expect(signingFailureText(tOf('en'), 'UNEXPECTED_ERROR')).toBe('code UNEXPECTED_ERROR')
  })
})

describe('skipReasonText: why an invoice was left out of a bank payment', () => {
  const tOf = (locale: 'sv' | 'en') =>
    createTranslator({ locale, messages: { bank_payments: messages(locale) }, namespace: 'bank_payments' }) as unknown as BankPaymentsTranslator

  it('names the PlusGiro account Nordea takes the payment from, in both languages', () => {
    expect(skipReasonText(tOf('sv'), 'plusgiro_account_required', 'Plusgirokonto (1920)')).toBe('kan bara betalas från Plusgirokonto (1920), företagets plusgirokonto hos Nordea')
    expect(skipReasonText(tOf('en'), 'plusgiro_account_required', 'Plusgirokonto (1920)')).toBe("can only be paid from Plusgirokonto (1920), the company's PlusGiro account at Nordea")
  })

  it('says how to get one, or where to pay instead, when none is connected', () => {
    expect(skipReasonText(tOf('sv'), 'plusgiro_account_required', null)).toBe(
      'kan bara betalas från företagets plusgirokonto hos Nordea: koppla det under Inställningar → Källor, eller betala i Nordeas egen app',
    )
    expect(skipReasonText(tOf('en'), 'plusgiro_account_required', null)).toBe(
      "can only be paid from the company's PlusGiro account at Nordea: connect it under Settings → Sources, or pay in Nordea's own app",
    )
  })

  it('keeps the sentence of every other reason, and the reason itself where there is none', () => {
    expect(skipReasonText(tOf('sv'), 'already_in_payment', 'Plusgirokonto (1920)')).toBe(messages('sv').skip_already_in_payment)
    expect(skipReasonText(tOf('sv'), 'something_new', null)).toBe('something_new')
  })
})
