import { describe, expect, it } from 'vitest'
import { peppolOrderReceiving } from '../peppol-order-receiving'

describe('peppolOrderReceiving', () => {
  it('promises no receiving to a company that cannot receive (a sole trader), ticked or not', () => {
    expect(peppolOrderReceiving({ receivingBlocked: true, receivingSupported: true, wantsReceiving: false })).toBe('never')
    expect(peppolOrderReceiving({ receivingBlocked: true, receivingSupported: true, wantsReceiving: true })).toBe('never')
  })

  it('promises no receiving where the installation does not receive', () => {
    expect(peppolOrderReceiving({ receivingBlocked: false, receivingSupported: false, wantsReceiving: true })).toBe('never')
  })

  it('says receiving is included when the box is ticked, and can be switched on later when it is not', () => {
    expect(peppolOrderReceiving({ receivingBlocked: false, receivingSupported: true, wantsReceiving: true })).toBe('on')
    expect(peppolOrderReceiving({ receivingBlocked: false, receivingSupported: true, wantsReceiving: false })).toBe('later')
  })
})
