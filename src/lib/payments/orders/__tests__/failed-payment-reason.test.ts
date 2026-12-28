import { describe, expect, it } from 'vitest'
import { createTranslator } from 'next-intl'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'
import { failedPaymentReasonText, type BankPaymentsTranslator } from '../failed-payment-reason'

function bankPayments(messages: Record<string, unknown>, locale: string): BankPaymentsTranslator {
  return createTranslator({ locale, messages, namespace: 'bank_payments' }) as unknown as BankPaymentsTranslator
}

describe('failedPaymentReasonText', () => {
  const t = bankPayments(sv, 'sv')

  it('says the bank reason in words when Betalningar knows the code', () => {
    expect(failedPaymentReasonText(t, 'rejected', 'PSU_RIGHTS_MISSING')).toBe(sv.bank_payments.provider_PSU_RIGHTS_MISSING)
  })

  it('says what happened, with the code when the bank gave one Betalningar does not know', () => {
    expect(failedPaymentReasonText(t, 'rejected', 'RAW')).toBe('Banken avvisade betalningen. Bankens kod: RAW.')
    expect(failedPaymentReasonText(t, 'failed', null)).toBe('Banken tog inte emot betalningen.')
    expect(failedPaymentReasonText(t, 'cancelled', null)).toBe('Betalningen avbröts innan den betalades ut.')
    expect(failedPaymentReasonText(t, 'unsigned', null)).toBe('Utan signering betalar banken inget.')
  })

  it('says how the BankID of a payment never signed ended as Betalningar does: to try again, the person cancels it first', () => {
    expect(failedPaymentReasonText(t, 'unsigned', 'SIGNING_SESSION_EXPIRED')).toBe('Ej signerad: tiden för BankID gick ut.')
    expect(failedPaymentReasonText(bankPayments(en, 'en'), 'unsigned', 'SIGNING_SESSION_EXPIRED')).toBe('Not signed: the BankID timed out.')
    // What has to be put right before it is made again is said as everywhere else.
    expect(failedPaymentReasonText(t, 'unsigned', 'PSU_RIGHTS_MISSING')).toBe(sv.bank_payments.provider_PSU_RIGHTS_MISSING)
    expect(failedPaymentReasonText(t, 'rejected', 'SIGNING_SESSION_EXPIRED')).toBe(sv.bank_payments.provider_SIGNING_SESSION_EXPIRED)
  })

  // Codes Open Payments documents (error_messages.md) and Connect's own refusal of a reference
  // (REFERENCE_INVALID): each reached people as a bare code, after a payment or a BankID.
  it.each([
    'AUTHENTICATION_SESSION_EXPIRED',
    'AUTHENTICATION_SESSION_PSU_CANCELLED',
    'AUTHENTICATION_SESSION_ONGOING',
    'BANK_SERVICE_UNAVAILABLE',
    'RESOURCE_UNKNOWN',
    'REFERENCE_INVALID',
  ])('says %s in words, in Swedish and in English', (code) => {
    for (const [messages, locale] of [[sv, 'sv'], [en, 'en']] as const) {
      const text = failedPaymentReasonText(bankPayments(messages, locale), 'rejected', code)
      expect(text, locale).toBe((messages.bank_payments as Record<string, string>)[`provider_${code}`])
      expect(text, locale).not.toContain(code)
    }
  })

  it('says which account Nordea takes a giro payment from, and what to do without one', () => {
    const [swedish, english] = [t, bankPayments(en, 'en')].map((texts) => failedPaymentReasonText(texts, 'failed', 'NORDEA_PLUSGIRO_ACCOUNT_REQUIRED'))
    expect(swedish).toMatch(/plusgirokonto.*Gör betalningen igen från plusgirokontot\..*Inställningar → Källor, eller betalar i Nordeas egen app\.$/)
    expect(english).toMatch(/PlusGiro account.*Make the payment again from the PlusGiro account\..*Settings → Sources, or pay in Nordea's own app\.$/)
  })

  it('names another account as a way out of missing rights, not only the online bank', () => {
    expect(failedPaymentReasonText(t, 'rejected', 'PSU_RIGHTS_MISSING')).toContain('ett annat konto')
    expect(failedPaymentReasonText(bankPayments(en, 'en'), 'rejected', 'PSU_RIGHTS_MISSING')).toContain('another account')
  })

  it('speaks English to an English screen', () => {
    expect(failedPaymentReasonText(bankPayments(en, 'en'), 'rejected', 'RAW')).toBe("The bank rejected the payment. The bank's code: RAW.")
  })
})
