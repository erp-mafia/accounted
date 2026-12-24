import { describe, expect, it } from 'vitest'
import en from '@/messages/en.json'
import sv from '@/messages/sv.json'
import { countersignOrders, listedStatus, PAYMENT_ORDER_STATUS_BADGE, signAgainOrders, signsAnew } from '../payment-order-status'

const row = (id: string, batch_id: string | null, sign_again?: boolean) => ({ id, batch_id, sign_again })

describe('Signera igen on a Betalningar row (crm#1282)', () => {
  it('signs again every order of the signing that waits unsigned at the bank, not just the row clicked', () => {
    const orders = [row('a', 'batch-1', true), row('b', 'batch-1', true), row('c', 'batch-2', true), row('d', 'batch-1', false)]
    expect(signAgainOrders(orders[0]!, orders).map((o) => o.id)).toEqual(['a', 'b'])
  })

  it('offers nothing for a row the server does not mark, or one from a server before the flag', () => {
    const orders = [row('a', 'batch-1', false), row('b', 'batch-1'), row('c', null, true)]
    for (const order of orders) expect(signAgainOrders(order, orders)).toEqual([])
  })
})

describe('Kontrasignera on a Betalningar row', () => {
  it('shows every payment the BankID signs: those that wait for the other signatory, and one of the signing the bank still confirms', () => {
    const waiting = { id: 'a', batch_id: 'batch-1', status: 'awaiting_second_signer' as const }
    const orders = [
      waiting,
      { id: 'b', batch_id: 'batch-1', status: 'awaiting_signature' as const, bank_confirming: true },
      { id: 'c', batch_id: 'batch-1', status: 'accepted' as const, bank_confirming: false },
      { id: 'd', batch_id: 'batch-2', status: 'awaiting_second_signer' as const },
      { id: 'e', batch_id: 'batch-2', status: 'awaiting_signature' as const, bank_confirming: true },
    ]
    expect(countersignOrders(waiting, orders).map((o) => o.id)).toEqual(['a', 'b'])
  })
})

describe('what a row with Signera igen reads', () => {
  const reads = (order: Parameters<typeof listedStatus>[0]) => [sv, en].map((m) => m.bank_payments[`status_${listedStatus(order)}`])

  it('waits for its signature, marked as such: nobody has signed it and the bank pays nothing unsigned, so it is not in payment', () => {
    const unsigned = { status: 'submitted', sign_again: true } as const
    expect(reads(unsigned)).toEqual(['Väntar på signering', 'Awaiting signature'])
    expect(PAYMENT_ORDER_STATUS_BADGE[listedStatus(unsigned)]).toBe('warning')
  })

  it('leaves every other row its own status', () => {
    expect(reads({ status: 'submitted', sign_again: false })).toEqual(['I betalning', 'In payment'])
    expect(reads({ status: 'submitted' })).toEqual(['I betalning', 'In payment'])
    expect(reads({ status: 'accepted' })).toEqual(['Planerad', 'Scheduled'])
  })
})

describe('a BankID that ended unsigned offers a new signing over the orders the server let go (crm#1470)', () => {
  it('when the server names orders to sign anew', () => {
    expect(signsAnew({ status: 'failed', sign_anew: ['o1'] })).toBe(true)
  })

  it('never when it names none (a failure signing cannot fix, a payment the bank kept), for a signing still waiting at the bank, or from a server before the field', () => {
    expect(signsAnew({ status: 'failed', sign_anew: [] })).toBe(false)
    expect(signsAnew({ status: 'created', sign_anew: ['o1'] })).toBe(false)
    expect(signsAnew({ status: 'failed' })).toBe(false)
  })
})
