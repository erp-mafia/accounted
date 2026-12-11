import { describe, expect, it } from 'vitest'
import { keepsAccountHolderSigns, saysAccountHolderSigns } from '../payment-order-status'
import type { SigningView } from '../payments-client'

const view = (status: SigningView['status'], extra: Partial<SigningView> = {}): SigningView => ({
  batch_id: 'batch-1',
  status,
  challenge: null,
  failure_code: null,
  step: null,
  orders: [],
  ...extra,
})

describe('the line that says the account\'s holder has to sign', () => {
  it('shows while a signing whose start named the holder waits for its BankID', () => {
    expect(saysAccountHolderSigns(view('awaiting_signature', { account_holder_signs: true }), false)).toBe(true)
  })

  it('stays away when the start said nothing: every signing on hosted, and one where the owner\'s number was typed', () => {
    expect(saysAccountHolderSigns(view('awaiting_signature'), false)).toBe(false)
    expect(saysAccountHolderSigns(view('awaiting_signature', { account_holder_signs: false }), false)).toBe(false)
    expect(saysAccountHolderSigns(null, false)).toBe(false)
  })

  it('stays away once no BankID is awaited: signed, failed, or waiting to be signed again', () => {
    for (const status of ['created', 'signed', 'failed', 'rejected', 'cancelled', 'awaiting_second_signer'] as const) {
      expect(saysAccountHolderSigns(view(status, { account_holder_signs: true }), false)).toBe(false)
    }
  })

  it('never shows for another signatory\'s signature', () => {
    expect(saysAccountHolderSigns(view('awaiting_signature', { account_holder_signs: true }), true)).toBe(false)
  })
})

describe('what a later answer keeps from the signing start', () => {
  it('keeps the fact through the polls and a restart, which do not repeat it', () => {
    const start = view('awaiting_signature', { account_holder_signs: true })
    const poll = keepsAccountHolderSigns(start, view('awaiting_signature'))
    expect(poll.account_holder_signs).toBe(true)
    expect(saysAccountHolderSigns(poll, false)).toBe(true)
    // A restart may move the payments to a new signing: the same payments, the same holder.
    const restarted = keepsAccountHolderSigns(poll, view('awaiting_signature', { batch_id: 'batch-2' }))
    expect(restarted).toMatchObject({ batch_id: 'batch-2', account_holder_signs: true })
  })

  it('adds nothing when the start said nothing, and leaves an answer that says it alone', () => {
    const plain = view('awaiting_signature')
    expect(keepsAccountHolderSigns(null, plain)).toBe(plain)
    expect(keepsAccountHolderSigns(view('awaiting_signature'), plain)).toBe(plain)
    expect(keepsAccountHolderSigns(view('awaiting_signature', { account_holder_signs: false }), plain)).toBe(plain)
    const says = view('awaiting_signature', { account_holder_signs: true })
    expect(keepsAccountHolderSigns(null, says)).toBe(says)
  })
})
