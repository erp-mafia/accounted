import { describe, expect, it } from 'vitest'
import { checkedPeppolRefusal, peppolRefusalForInvoice, type PeppolRefusalState } from '../peppol-refusal-state'

describe('Peppol refusal ownership', () => {
  const sent: PeppolRefusalState = { invoiceId: 'invoice-a', text: 'Recipient unavailable', source: 'send' }
  const checked: PeppolRefusalState = { invoiceId: 'invoice-a', text: 'Buyer reference required', source: 'check' }

  it.each([null, 'Buyer reference required'])('retains a real send refusal after a later check answers %s', reason => {
    expect(checkedPeppolRefusal(sent, 'invoice-a', reason)).toBe(sent)
  })
  it('clears a check refusal when the preview gates pass or the check fails open', () => {
    expect(checkedPeppolRefusal(checked, 'invoice-a', null)).toBeNull()
  })
  it('replaces a check refusal with its latest reason', () => {
    expect(checkedPeppolRefusal(checked, 'invoice-a', 'Missing endpoint')).toEqual({ invoiceId: 'invoice-a', text: 'Missing endpoint', source: 'check' })
  })
  it('never shows the previous invoice reason on the next invoice', () => {
    expect(peppolRefusalForInvoice(sent, 'invoice-b')).toBeNull()
    expect(peppolRefusalForInvoice(checked, 'invoice-b')).toBeNull()
    expect(peppolRefusalForInvoice(sent, 'invoice-a')).toBe(sent.text)
  })
  it('shows a new invoice check reason with that invoice only', () => {
    const next = checkedPeppolRefusal(sent, 'invoice-b', 'Buyer reference required')
    expect(peppolRefusalForInvoice(next, 'invoice-b')).toBe('Buyer reference required')
    expect(peppolRefusalForInvoice(next, 'invoice-a')).toBeNull()
  })
  it('does not erase another invoice reason on a clean check', () => {
    expect(checkedPeppolRefusal(sent, 'invoice-b', null)).toBe(sent)
  })
  it('shows no reason for a closed or unloaded invoice', () => {
    expect(peppolRefusalForInvoice(sent, undefined)).toBeNull()
    expect(peppolRefusalForInvoice(null, 'invoice-a')).toBeNull()
  })
})
