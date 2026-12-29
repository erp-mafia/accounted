import { describe, expect, it } from 'vitest'
import { createTranslator } from 'next-intl'
import en from '@/messages/en.json'
import sv from '@/messages/sv.json'
import { signingFinished, stageAfter, stoppedText } from '../BankIdSigningFlow'
import type { SigningView } from '../payments-client'

const view = (status: SigningView['status'], failure_code: string | null, sign_anew: string[] = []): SigningView => ({
  batch_id: 'batch-1',
  status,
  challenge: null,
  failure_code,
  step: null,
  follow_up: false,
  sign_anew,
  orders: [],
})

describe('where the signing flow goes after a poll (crm#1470)', () => {
  it('stays on the signing step, to sign anew, when the BankID ended unsigned and the server let the orders go', () => {
    expect(signingFinished(view('failed', 'SIGNING_SESSION_EXPIRED', ['o1']))).toBe(false)
  })

  it('stops, naming the payment, when the bank refused the signing for it and nothing can be signed from here', () => {
    const refused_payments = [{ id: 'o2', code: 'FORMAT_ERROR' }]
    expect(stageAfter({ ...view('failed', 'PAYMENT_FAILED'), refused_payments })).toBe('stopped')
    // The other payments were let go: they are signed anew without it.
    expect(stageAfter({ ...view('failed', 'PAYMENT_FAILED', ['o1']), refused_payments })).toBe('signing')
    // Not on the signing link, which would sign the refused payment with them.
    expect(stageAfter({ ...view('failed', 'PAYMENT_FAILED', ['o1']), refused_payments }, true)).toBe('stopped')
    expect(stageAfter(view('awaiting_signature', null))).toBe('signing')
  })

  it('never says that the payments are sent when nothing was signed: a failure that ends it, or an end another screen was told first', () => {
    // A payment the bank keeps, which the server no longer follows for the screen.
    const kept = { ...view('failed', null), orders: [{ id: 'o1', status: 'submitted', provider_status: 'ACTC', outcome_unknown: false, bank_confirming: false, signing_stopped: true }] }
    for (const unsigned of [view('failed', 'PSU_RIGHTS_MISSING'), view('failed', null), view('cancelled', null), kept]) {
      expect(stageAfter(unsigned)).toBe('stopped')
      expect(stageAfter(unsigned, true)).toBe('stopped')
    }
    for (const signed of [view('signed', null), view('awaiting_second_signer', null)]) {
      expect(stageAfter(signed)).toBe('done')
      expect(stageAfter(signed, true)).toBe('done')
    }
  })

  it('waits on the signing step while the server still follows a signing that stopped, for the reason and until it can be signed anew', () => {
    const followed: SigningView = { ...view('failed', 'RAW'), follow_up: true, orders: [{ id: 'o1', status: 'submitted', provider_status: 'RCVD', outcome_unknown: false, signing_stopped: true }] }
    expect(stageAfter(followed)).toBe('signing')
    expect(stageAfter(followed, true)).toBe('signing')
    // It is known which payment the bank refused, and the others are not let go yet.
    const refused_payments = [{ id: 'o2', code: 'FORMAT_ERROR' }]
    expect(stageAfter({ ...followed, refused_payments })).toBe('signing')
    // The signing link would sign the refused payment with them: nothing to wait for there.
    expect(stageAfter({ ...followed, refused_payments }, true)).toBe('stopped')
    // A signed one the bank is still confirming is over.
    expect(stageAfter({ ...view('signed', null), follow_up: true })).toBe('done')
  })

  it.each(['sv', 'en'] as const)('gives the reason only of a failure for good: any other tells the person to do what the stopped screen has no way to (%s)', (locale) => {
    const messages = (locale === 'sv' ? sv : en).bank_payments
    const t = createTranslator({ locale, messages: { bank_payments: messages }, namespace: 'bank_payments' }) as unknown as Parameters<typeof stoppedText>[0]
    expect(stoppedText(t, 'PSU_RIGHTS_MISSING')).toBe(messages.provider_PSU_RIGHTS_MISSING)
    expect(stoppedText(t, 'PSU_RIGHTS_MISSING', 1)).toBe(messages.provider_PSU_RIGHTS_MISSING)
    for (const code of ['SIGNING_SESSION_EXPIRED', 'BASKET_PAYMENTS_PARTIALLY_REJECTED', null]) {
      expect(stoppedText(t, code)).toBe(messages.signing_poll_ended)
      // While the bank keeps payments of it, when they can be signed.
      expect(stoppedText(t, code, 2)).toContain(locale === 'sv' ? 'inte släppt 2 betalningar' : 'not let go of 2 payments')
    }
  })

  it('shows the result when nothing is offered to sign anew', () => {
    expect(signingFinished(view('failed', 'PSU_RIGHTS_MISSING'))).toBe(true)
    expect(signingFinished(view('signed', null))).toBe(true)
  })
})
