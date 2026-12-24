import { describe, expect, it } from 'vitest'
import { signingFinished, stageAfter } from '../BankIdSigningFlow'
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
    for (const unsigned of [view('failed', 'PSU_RIGHTS_MISSING'), view('failed', null), view('cancelled', null)]) {
      expect(stageAfter(unsigned)).toBe('stopped')
      expect(stageAfter(unsigned, true)).toBe('stopped')
    }
    // A payment the bank kept: listed with where it stands, but not under the link's "sent".
    const kept = { ...view('failed', 'SIGNING_CANCELLED'), orders: [{ id: 'o1', status: 'submitted', provider_status: null, outcome_unknown: true, bank_confirming: false }] }
    expect(stageAfter(kept)).toBe('done')
    expect(stageAfter(kept, true)).toBe('stopped')
    expect(stageAfter(view('signed', null), true)).toBe('done')
    expect(stageAfter(view('awaiting_second_signer', null), true)).toBe('done')
  })

  it('shows the result when nothing is offered to sign anew', () => {
    expect(signingFinished(view('failed', 'PSU_RIGHTS_MISSING'))).toBe(true)
    expect(signingFinished(view('signed', null))).toBe(true)
  })
})
