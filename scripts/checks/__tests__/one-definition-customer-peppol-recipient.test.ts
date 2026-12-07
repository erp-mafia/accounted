/**
 * The guard of the customer's Peppol recipient (customer-peppol-recipient):
 * the e-invoice goes to the card's own Peppol id when it holds one, so a
 * send confirm that writes 0007 and the customer's org number by hand names
 * another recipient than the send addresses.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/customer-peppol-recipient.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('customer-peppol-recipient', () => {
  it.each([
    // The two send confirms as they named the recipient before buyerPeppolRecipientLabel.
    '    ? `0007:${normalizeOrgNumber(invoice.customer.org_number) ?? invoice.customer.org_number}`',
    "        recipient: `0007:${normalizeOrgNumber(selectedCustomer?.org_number) ?? ''}`,",
    "  recipient: { scheme: '0007', identifier: orgNumber },",
    "  const [scheme, identifier] = customer.peppol_id.split(':')",
  ])('flags: %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'const peppolRecipientLabel = buyerPeppolRecipientLabel(invoice.customer)',
    'recipient: buyerPeppolRecipientLabel(selectedCustomer),',
    // The seller is the company, its own rule (company-peppol-sender).
    'const label = `0007:${settings.org_number}`',
    // Reading an EndpointID the sender wrote, not addressing one.
    "const match = typeof endpoint === 'string' ? endpoint.match(/^0007:(\\d{10})$/) : null",
    "recipient: { scheme: '0007', identifier: '5566778899' },",
  ])('leaves: %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
